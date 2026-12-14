#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { summarizeProviderRatings, toProviderMetricsRecord } from '../src/utils/providerNativeRatings.mjs';
import { getProviderNativeSource, listProviderNativeSources } from '../src/utils/providerNativeSources.mjs';
import { normaliseSince } from '../src/utils/refreshWindow.mjs';

/**
 * @description Captures provider-native advanced game box scores for a whole season, stores the
 * raw payloads under a stable per-game path (so a rerun resumes instead of refetching), loads the
 * ratings into `team_game_stats.provider_metrics`, and reports the internal consistency of the
 * provider series. A timeout is recorded as a retrieval blocker, never as a missing field.
 */

const root = path.resolve(import.meta.dirname, '..');

const args = process.argv.slice(2);
/**
 * @description Reads a `--name=value` argument.
 * @param {string} name - Argument name without dashes.
 * @returns {string | undefined} Argument value when present.
 */
function arg(name) {
	const prefix = `--${name}=`;
	return args.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}
const captureEnabled = args.includes('--capture');
const writeEnabled = args.includes('--write');
const leagueArg = (arg('league') || listProviderNativeSources().join(',')).split(',').map((value) => value.trim()).filter(Boolean);
const seasonArg = arg('season');
const limitArg = Number(arg('limit') || '0');
const concurrency = Number(arg('concurrency') || '4');
const delayMs = Number(arg('delay') || '150');
const timeoutMs = Number(arg('timeout') || '20000');
const reportArg = arg('report');
// A window keeps a refresh from recapturing the whole season: a settled game already carries
// its provider series, so only games inside the window, or games still missing it, are read.
const sinceArg = normaliseSince(arg('since'));
if (arg('since') !== undefined && !sinceArg) {
	throw new Error(`--since must be a calendar date like 2026-12-13 (got "${arg('since')}").`);
}
const recapture = args.includes('--recapture');
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new RangeError('concurrency must be an integer between 1 and 8');
if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 5000) throw new RangeError('delay must be an integer between 0 and 5000 ms');
if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) throw new RangeError('timeout must be an integer between 1000 and 60000 ms');
if (!Number.isInteger(limitArg) || limitArg < 0) throw new RangeError('limit must be a non-negative integer');
if (delayMs * concurrency > 5000) throw new RangeError('delay × concurrency must stay at or below 5000 ms to keep provider load modest');

/**
 * @description Returns the season whose completed games should be captured, defaulting to the most
 * recent season with a final game.
 * @param {DatabaseSync} db - League database.
 * @returns {string | null} Canonical season identifier.
 */
function latestFinalSeason(db) {
	const row = db.prepare("SELECT season_id FROM games WHERE game_state = 'final' ORDER BY game_date DESC LIMIT 1").get();
	return row ? String(row.season_id) : null;
}

/**
 * @description Resolves a requested year to the catalog's own season label. Some leagues
 * prefix the label (the WNBA writes `WNBA2026`), so an exact match on `2026` finds no
 * completed game and a provider recapture would otherwise remove the series it was meant
 * to restore.
 * @param {DatabaseSync} db - League database.
 * @param {string | undefined} requested - Season argument from the command line.
 * @returns {string | null} Canonical season identifier.
 */
function resolveSeason(db, requested) {
	if (!requested) return latestFinalSeason(db);
	const exact = db.prepare('SELECT 1 FROM games WHERE season_id = ? LIMIT 1').get(requested);
	if (exact) return String(requested);
	const matches = db.prepare("SELECT DISTINCT season_id FROM games WHERE season_id LIKE '%' || ? || '%'")
		.all(String(requested))
		.map((row) => String(row.season_id));
	return matches.length === 1 ? matches[0] : String(requested);
}

/**
 * @description Lists completed game IDs for a season, newest first.
 * @param {DatabaseSync} db - League database.
 * @param {string} season - Canonical season identifier.
 * @param {number} limit - Maximum rows (0 means no limit).
 * @param {string} [since] - Inclusive `YYYY-MM-DD` window start.
 * @returns {Array<{id: string, game_date: string}>} Completed games.
 */
function completedGames(db, season, limit, since) {
	const rows = since
		? db.prepare("SELECT id, game_date FROM games WHERE game_state = 'final' AND season_id = ? AND game_date >= ? ORDER BY game_date DESC")
			.all(season, since)
		: db.prepare("SELECT id, game_date FROM games WHERE game_state = 'final' AND season_id = ? ORDER BY game_date DESC")
			.all(season);
	return limit > 0 ? rows.slice(0, limit) : rows;
}

/**
 * @description Lists the completed games whose every stored team row already carries a provider
 * series. Recapturing those adds nothing and is what made the intraday refresh read the season.
 * @param {DatabaseSync} db - League database.
 * @param {string} season - Canonical season identifier.
 * @returns {Set<string>} Game ids already captured.
 */
function capturedGames(db, season) {
	const rows = db.prepare(`SELECT g.id FROM games g
		WHERE g.season_id = ? AND g.game_state = 'final'
		AND (SELECT COUNT(*) FROM team_game_stats t WHERE t.game_id = g.id) > 0
		AND (SELECT COUNT(*) FROM team_game_stats t WHERE t.game_id = g.id
			AND (t.provider_metrics IS NULL OR t.provider_metrics = '')) = 0`).all(season);
	return new Set(rows.map((row) => String(row.id)));
}

/**
 * @description Reads one team's stored final points so a published offensive rating can be checked
 * against its own possession denominator.
 * @param {DatabaseSync} db - League database.
 * @param {string} gameId - Canonical game identifier.
 * @param {string} teamId - Provider team identifier.
 * @returns {number | null} Stored points, or null when the row is absent.
 */
function storedPoints(db, gameId, teamId) {
	const row = db.prepare('SELECT pts FROM team_game_stats WHERE game_id = ? AND CAST(team_id AS TEXT) = ?').get(gameId, String(teamId));
	if (!row) return null;
	const points = Number(row.pts);
	return Number.isFinite(points) ? points : null;
}

/**
 * @description Reads the stored box counts for one team row so the shipped possession estimate can
 * be compared with the provider's own possession count.
 * @param {DatabaseSync} db - League database.
 * @param {string} gameId - Canonical game identifier.
 * @param {string} teamId - Provider team identifier.
 * @returns {{points: number | null, boxPossessions: number | null, boxOffensiveRating: number | null}} Box estimate.
 */
function boxEstimate(db, gameId, teamId) {
	const row = db.prepare('SELECT fga,oreb,tov,fta,pts FROM team_game_stats WHERE game_id = ? AND CAST(team_id AS TEXT) = ?')
		.get(gameId, String(teamId));
	if (!row) return { points: null, boxPossessions: null, boxOffensiveRating: null };
	const counts = [row.fga, row.oreb, row.tov, row.fta].map(Number);
	const points = Number(row.pts);
	if (!counts.every(Number.isFinite) || !Number.isFinite(points)) return { points: null, boxPossessions: null, boxOffensiveRating: null };
	const [fga, oreb, tov, fta] = counts;
	const boxPossessions = Number((fga - oreb + tov + 0.44 * fta).toFixed(2));
	return {
		points,
		boxPossessions,
		boxOffensiveRating: boxPossessions > 0 ? Number(((100 * points) / boxPossessions).toFixed(3)) : null,
	};
}

/**
 * @description Returns an inclusive percentile of a sorted numeric array.
 * @param {number[]} sorted - Ascending values.
 * @param {number} fraction - Percentile fraction between 0 and 1.
 * @returns {number | null} Percentile value, or null for an empty input.
 */
function percentile(sorted, fraction) {
	if (sorted.length === 0) return null;
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
	return Number(sorted[index].toFixed(2));
}

/**
 * @description Fetches one game's advanced box score and writes a stable raw capture.
 * @param {import('../src/utils/providerNativeSources.mjs').ProviderNativeSource} league - Registered source.
 * @param {string} gameId - Canonical game identifier.
 * @returns {Promise<{gameId: string, status: number | null, contentType: string | null,
 *   capturePath: string | null, contentSha256: string | null, payloadText: string | null,
 *   retrieval: string, failure: string | null}>} Capture result.
 */
async function captureGame(league, gameId) {
	const url = league.buildCaptureUrl(gameId);
	const directory = path.join(root, 'data/raw', league.code, 'provider-native');
	await fs.mkdir(directory, { recursive: true });
	const capturePath = path.join(directory, `${gameId}.json`);
	const existing = await fs.readFile(capturePath, 'utf8').catch(() => null);
	if (existing !== null) {
		return {
			gameId, status: 200, contentType: 'application/json', capturePath: path.relative(root, capturePath),
			contentSha256: createHash('sha256').update(existing).digest('hex'), payloadText: existing,
			retrieval: 'reused-existing-capture', failure: null,
		};
	}
	if (!captureEnabled) {
		return { gameId, status: null, contentType: null, capturePath: null, contentSha256: null, payloadText: null, retrieval: 'planned-not-captured', failure: null };
	}
	let status = null;
	let contentType = null;
	let text = null;
	let failure = null;
	try {
		const response = await fetch(url, {
			headers: {
				'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
				referer: league.referer,
				origin: league.referer.replace(/\/$/, ''),
				accept: 'application/json, text/plain, */*',
			},
			signal: AbortSignal.timeout(timeoutMs),
		});
		status = response.status;
		contentType = response.headers.get('content-type');
		text = await response.text();
	} catch (error) {
		failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	}
	if (text === null) {
		return { gameId, status, contentType, capturePath: null, contentSha256: null, payloadText: null, retrieval: `failed: ${failure}`, failure };
	}
	await fs.writeFile(capturePath, text, { flag: 'wx' });
	return {
		gameId, status, contentType, capturePath: path.relative(root, capturePath),
		contentSha256: createHash('sha256').update(text).digest('hex'), payloadText: text,
		retrieval: status === 200 ? 'captured' : `http-${status}`, failure,
	};
}

/**
 * @description Runs the capture with a bounded worker pool so provider load stays predictable.
 * @param {Array<{id: string}>} games - Completed games to capture.
 * @param {import('../src/utils/providerNativeSources.mjs').ProviderNativeSource} league - Registered source.
 * @returns {Promise<Array<Awaited<ReturnType<typeof captureGame>>>>} Capture results in input order.
 */
async function captureSeason(games, league) {
	const results = new Array(games.length);
	let cursor = 0;
	const workers = Array.from({ length: Math.min(concurrency, games.length) }, async () => {
		while (cursor < games.length) {
			const index = cursor++;
			if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
			results[index] = await captureGame(league, games[index].id);
		}
	});
	await Promise.all(workers);
	return results;
}

/**
 * @description Loads captured ratings into `team_game_stats.provider_metrics`, leaving an existing
 * non-empty value in place so a rerun does not rewrite a previously accepted capture.
 * @param {DatabaseSync} db - League database.
 * @param {string} gameId - Canonical game identifier.
 * @param {Array<{teamId: string}>} teams - Team rows present in the stored box score.
 * @param {ReturnType<typeof normalizeAdvancedBoxScore>} capture - Normalized capture.
 * @param {string} capturedAt - UTC ISO timestamp of the request.
 * @returns {{updated: number, alreadyPresent: number}} Write outcome.
 */
function writeMetrics(db, gameId, teams, capture, capturedAt) {
	let updated = 0;
	let alreadyPresent = 0;
	for (const team of teams) {
		const record = toProviderMetricsRecord(capture, team, capturedAt);
		if (record === null) continue;
		const rows = db.prepare('SELECT game_id FROM team_game_stats WHERE game_id = ? AND CAST(team_id AS TEXT) = ? AND provider_metrics IS NOT NULL AND provider_metrics != \'\'')
			.all(gameId, String(team.teamId));
		if (rows.length > 0) {
			alreadyPresent += 1;
			continue;
		}
		const result = db.prepare('UPDATE team_game_stats SET provider_metrics = ? WHERE game_id = ? AND CAST(team_id AS TEXT) = ?')
			.run(record, gameId, String(team.teamId));
		updated += Number(result.changes);
	}
	return { updated, alreadyPresent };
}

const reports = [];
for (const code of leagueArg) {
	const league = getProviderNativeSource(code);
	if (!league) {
		throw new Error(`No provider-native capture source is registered for "${code}". Registered: ${listProviderNativeSources().join(', ')}. A league without a registered source publishes no captured rating series, so it is reported rather than fetched with another league's rules.`);
	}
	const exists = await fs.access(league.databasePath).then(() => true).catch(() => false);
	if (!exists) {
		reports.push({ league: code, error: 'league database is absent' });
		continue;
	}
	const db = new DatabaseSync(league.databasePath);
	try {
		const season = resolveSeason(db, seasonArg);
		if (season === null) {
			reports.push({ league: code, error: 'no completed game in the local catalog' });
			continue;
		}
		const listed = completedGames(db, season, limitArg, sinceArg);
		const alreadyCaptured = recapture ? new Set() : capturedGames(db, season);
		const games = listed.filter((game) => !alreadyCaptured.has(String(game.id)));
		if (alreadyCaptured.size > 0) {
			console.log(`\n${code.toUpperCase()} ${season}: ${listed.length} completed game(s) in scope, ${listed.length - games.length} already carry a provider series.`);
		}
		if (games.length === 0) {
			// A refresh that finds every settled game already captured has nothing to do. That is a
			// success, not a missing catalog.
			reports.push({
				league: code,
				season,
				status: listed.length === 0 ? 'no-completed-game-in-window' : 'nothing-to-capture',
				completedInScope: listed.length,
				error: listed.length === 0 ? 'no completed game in the local catalog within the window' : null,
			});
			continue;
		}
		const capturedAt = new Date().toISOString();
		const captures = await captureSeason(games, league);
		const games_ = [];
		const writeOutcome = { updated: 0, alreadyPresent: 0 };
		let capturedGameCount = 0;
		let reused = 0;
		let blockerCount = 0;
		const teamResiduals = [];
		for (const capture of captures) {
			let parsedPayload = null;
			try {
				parsedPayload = capture.payloadText === null ? null : JSON.parse(capture.payloadText);
			} catch {
				parsedPayload = null;
			}
			const normalized = parsedPayload === null ? null : league.normalizePayload(parsedPayload);
			const teams = db.prepare('SELECT team_id FROM team_game_stats WHERE game_id = ? ORDER BY team_id').all(capture.gameId);
			if (normalized === null) {
				if (capture.retrieval !== 'planned-not-captured') blockerCount += 1;
				games_.push({ gameId: capture.gameId, status: capture.status, retrieval: capture.retrieval, capturePath: capture.capturePath, contentSha256: capture.contentSha256, teamRowsInCatalog: teams.length, teamRowsInCapture: 0 });
				continue;
			}
			if (capture.retrieval === 'captured') capturedGameCount += 1;
			else if (capture.retrieval === 'reused-existing-capture') reused += 1;
			const summary = summarizeProviderRatings(normalized, (teamId) => storedPoints(db, capture.gameId, String(teamId)));
			const boxRows = summary.teams.map((team) => {
				const box = boxEstimate(db, capture.gameId, team.teamId);
				return {
					...team,
					boxPossessions: box.boxPossessions,
					boxOffensiveRating: box.boxOffensiveRating,
					possessionResidual: box.boxPossessions !== null && team.possessions !== null
						? Number((box.boxPossessions - team.possessions).toFixed(2))
						: null,
					offensiveRatingBoxResidual: box.boxOffensiveRating !== null && team.offensiveRating !== null
						? Number((box.boxOffensiveRating - team.offensiveRating).toFixed(3))
						: null,
				};
			});
			teamResiduals.push({ gameId: capture.gameId, ...summary, teams: boxRows });
			if (writeEnabled) {
				const outcome = writeMetrics(db, capture.gameId, teams.map((row) => ({ teamId: String(row.team_id) })), normalized, capturedAt);
				writeOutcome.updated += outcome.updated;
				writeOutcome.alreadyPresent += outcome.alreadyPresent;
			}
			games_.push({
				gameId: capture.gameId, status: capture.status, retrieval: capture.retrieval,
				capturePath: capture.capturePath, contentSha256: capture.contentSha256,
				teamRowsInCatalog: teams.length, teamRowsInCapture: normalized.teams.length,
				sharedPossession: summary.sharedPossession,
				maxOffensiveRatingResidual: summary.maxOffensiveRatingResidual,
				netRatingIdentities: summary.netRatingIdentities,
			});
		}
		const allTeams = teamResiduals.flatMap((game) => game.teams);
		const residuals = allTeams.map((team) => team.offensiveRatingResidual).filter((value) => value !== null);
		const netResiduals = allTeams.map((team) => team.netRatingResidual).filter((value) => value !== null);
		const mean = (values) => values.length
			? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(3))
			: null;
		const possessionResiduals = allTeams.map((team) => Math.abs(team.possessionResidual)).filter((value) => value !== null).sort((a, b) => a - b);
		const boxRatingResiduals = allTeams.map((team) => Math.abs(team.offensiveRatingBoxResidual)).filter((value) => value !== null).sort((a, b) => a - b);
		const seasonCounts = db.prepare("SELECT COUNT(*) c, SUM(game_state = 'final') f FROM games WHERE season_id = ?").get(season);
		const completeSeason = Number(seasonCounts.f) === Number(seasonCounts.c);
		// The NBA game ID prefix separates the preseason (001) and regular/postseason (002) series.
		// Grouping the residuals by prefix keeps a preseason box defect from reading as a
		// regular-season rating mismatch.
		const phaseGroups = new Map();
		for (const game of teamResiduals) {
			const prefix = game.gameId.slice(0, 3);
			const group = phaseGroups.get(prefix) ?? [];
			group.push(...game.teams);
			phaseGroups.set(prefix, group);
		}
		const byGameIdPrefix = [...phaseGroups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([prefix, teams]) => {
			const possessionValues = teams.map((team) => Math.abs(team.possessionResidual)).filter((value) => value !== null).sort((a, b) => a - b);
			const ratingValues = teams.map((team) => Math.abs(team.offensiveRatingBoxResidual)).filter((value) => value !== null).sort((a, b) => a - b);
			return {
				gameIdPrefix: prefix,
				teamRows: teams.length,
				meanAbsolutePossessionResidual: mean(possessionValues),
				maxAbsolutePossessionResidual: possessionValues.length ? possessionValues.at(-1) : null,
				meanAbsoluteOffensiveRatingResidual: mean(ratingValues),
				maxAbsoluteOffensiveRatingResidual: ratingValues.length ? ratingValues.at(-1) : null,
			};
		});
		reports.push({
			league: code,
			season,
			providerSource: league.source,
			catalogCompletedGames: games.length,
			capturedGames: capturedGameCount,
			reusedGames: reused,
			blockedGames: blockerCount,
			write: writeOutcome,
			coverage: {
				gamesWithTwoProviderTeamRows: capturedGameCount + reused,
				share: Number((((capturedGameCount + reused) / games.length) * 100).toFixed(2)),
			},
			possessions: {
				sharedGameCount: teamResiduals.filter((game) => game.sharedPossession).length,
				teamSpecificGameCount: teamResiduals.filter((game) => !game.sharedPossession).length,
			},
			seasonComplete: completeSeason,
			catalogSeasonGames: Number(seasonCounts.c),
			boxComparison: {
				comparedTeamRows: possessionResiduals.length,
				meanAbsolutePossessionResidual: mean(possessionResiduals),
				p95AbsolutePossessionResidual: percentile(possessionResiduals, 0.95),
				maxAbsolutePossessionResidual: possessionResiduals.length ? possessionResiduals.at(-1) : null,
				rowsWithinOnePossession: possessionResiduals.filter((value) => value <= 1).length,
				meanAbsoluteOffensiveRatingResidual: mean(boxRatingResiduals),
				maxAbsoluteOffensiveRatingResidual: boxRatingResiduals.length ? boxRatingResiduals.at(-1) : null,
				interpretation: 'Box estimate minus provider-native value: a measured mismatch, not parity. Provider series stays separate.',
			},
			byGameIdPrefix,
			providerIdentity: {
				comparedTeamRows: residuals.length,
				meanOffensiveRatingResidual: mean(residuals),
				maxOffensiveRatingResidual: residuals.length ? Number(Math.max(...residuals).toFixed(3)) : null,
				comparedNetRows: netResiduals.length,
				meanNetRatingResidual: mean(netResiduals),
				maxNetRatingResidual: netResiduals.length ? Number(Math.max(...netResiduals).toFixed(3)) : null,
				rowsWithinRoundingIdentity: netResiduals.filter((value) => Math.abs(value) <= 0.1).length,
				// A published rating that its own points/possession pair cannot reproduce is a provider
				// defect, not a box-estimate mismatch. Kept as its own count so one bad row cannot hide
				// inside a maximum.
				rowsFailingOwnIdentity: residuals.filter((value) => Math.abs(value) > 1).length,
				gamesFailingOwnIdentity: [...new Set(teamResiduals
					.filter((game) => game.teams.some((team) => team.offensiveRatingResidual !== null && Math.abs(team.offensiveRatingResidual) > 1))
					.map((game) => game.gameId))],
			},
			interpretation: !captureEnabled
				? 'Planning only: no request was made, so coverage and residuals are unmeasured.'
				: blockerCount > 0
					? `${blockerCount} captured game(s) could not be normalized; they are retrieval blockers, not evidence the provider omits the field.`
					: 'Every captured game published two provider team rows with possessions and ratings on this season sample.',
			games: games_,
		});
	} finally {
		db.close();
	}
}

const output = {
	auditVersion: 'provider-native-ratings-season-capture-v2',
	generatedAt: new Date().toISOString(),
	captureEnabled,
	writeEnabled,
	timeoutMs,
	concurrency,
	delayMs,
	reports,
};
const serialized = JSON.stringify(output, null, 2);
console.log(serialized);
if (reportArg) {
	const reportPath = path.resolve(reportArg);
	await fs.mkdir(path.dirname(reportPath), { recursive: true });
	await fs.writeFile(reportPath, serialized, { flag: 'wx' });
}
