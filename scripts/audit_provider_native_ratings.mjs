#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/**
 * @description Captures the official game-level advanced box score for the NBA or WNBA and
 * reports whether it publishes provider-native possessions and ratings (`POSS`, `PACE`,
 * `OFF_RATING`, `DEF_RATING`, `NET_RATING`). A timeout or non-200 response is recorded as a
 * retrieval blocker, never as evidence that the source lacks the field.
 */

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const sampleArg = args.find((arg) => arg.startsWith('--sample='));
const reportArg = args.find((arg) => arg.startsWith('--report='));
const timeoutMs = Number(args.find((arg) => arg.startsWith('--timeout='))?.slice('--timeout='.length) || 15000);
const sampleSize = Number(sampleArg?.slice('--sample='.length) || 3);
if (!Number.isInteger(sampleSize) || sampleSize < 1 || sampleSize > 10) throw new RangeError('sample must be an integer between 1 and 10');
if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new RangeError('timeout must be an integer between 1 and 60000 ms');

const leagues = [
	{ code: 'nba', databasePath: path.join(root, 'data/SQL/NBA.sqlite'), host: 'https://stats.nba.com', referer: 'https://www.nba.com/' },
	{ code: 'wnba', databasePath: path.join(root, 'data/SQL/WNBA.sqlite'), host: 'https://stats.wnba.com', referer: 'https://www.wnba.com/' },
];

// Candidate field names cover the legacy result-set spelling and the v3 camelCase schema.
const fieldCandidates = {
	possessions: ['POSS', 'possessions'],
	pace: ['PACE', 'pace'],
	offensiveRating: ['OFF_RATING', 'offensiveRating'],
	defensiveRating: ['DEF_RATING', 'defensiveRating'],
	netRating: ['NET_RATING', 'netRating'],
};

function candidateValue(statistics, names) {
	for (const name of names) {
		if (!(name in statistics)) continue;
		const value = statistics[name];
		const number = Number(value);
		return { field: name, value, number: Number.isFinite(number) ? number : null };
	}
	return null;
}

/**
 * @description Returns the latest completed game IDs for the league's canonical database.
 * @param {string} databasePath - SQLite database that holds the game catalog.
 * @param {number} limit - Maximum number of game IDs to select.
 * @returns {string[]} Completed game IDs, newest first.
 */
function completedGameIds(databasePath, limit) {
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		return db.prepare("SELECT id FROM games WHERE game_state = 'final' ORDER BY game_date DESC LIMIT ?")
			.all(limit).map((row) => String(row.id));
	} finally {
		db.close();
	}
}

/**
 * @description Reads the stored final box row for one team so a published rating can be
 * checked against its own possession denominator and the shipped box estimate.
 * @param {string} databasePath - SQLite database with the final box rows.
 * @param {string} gameId - Canonical game identifier.
 * @param {string} teamId - Provider team identifier.
 * @returns {Object|null} The stored team counts, or null when the row is absent.
 */
function storedTeamRow(databasePath, gameId, teamId) {
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		return db.prepare('SELECT fga,oreb,tov,fta,pts FROM team_game_stats WHERE game_id = ? AND CAST(team_id AS TEXT) = ?')
			.get(gameId, String(teamId)) || null;
	} finally {
		db.close();
	}
}

async function probeGame(league, gameId) {
	const url = new URL(`${league.host}/stats/boxscoreadvancedv3`);
	url.search = new URLSearchParams({ GameID: gameId, LeagueID: '00', Season: '', SeasonType: 'Regular Season' }).toString();
	let status = null;
	let text = null;
	let contentType = null;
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
	const extension = (contentType || '').includes('json') && text ? '.json' : '.txt';
	const captureDirectory = path.join(root, 'data/raw', league.code, 'advanced-audit');
	await fs.mkdir(captureDirectory, { recursive: true });
	const captureName = `${new Date().toISOString().replace(/[:.]/g, '-')}-${gameId}-status-${status ?? 'error'}${extension}`;
	const capturePath = path.join(captureDirectory, captureName);
	if (text !== null) await fs.writeFile(capturePath, text, { flag: 'wx' });
	let payload = null;
	try { payload = text === null ? null : JSON.parse(text); } catch { payload = null; }
	const advanced = payload?.boxScoreAdvanced;
	const report = {
		gameId, url: url.toString(), status, contentType,
		retrieval: failure ? `failed: ${failure}` : status === 200 && advanced ? 'captured' : status === 200 ? 'captured-without-advanced-box-score' : `http-${status}`,
		capturePath: text !== null ? path.relative(root, capturePath) : null,
		contentSha256: text === null ? null : createHash('sha256').update(text).digest('hex'),
		teamStatisticsKeys: [],
		providerNative: null,
	};
	if (!advanced) return report;
	const teams = [];
	for (const side of [advanced.homeTeam, advanced.awayTeam]) {
		if (!side) continue;
		const statistics = side.statistics || {};
		report.teamStatisticsKeys.push(Object.keys(statistics));
		const stored = storedTeamRow(league.databasePath, gameId, side.teamId);
		const points = stored && Number.isFinite(Number(stored.pts)) ? Number(stored.pts) : null;
		const boxPossessions = stored && [stored.fga, stored.oreb, stored.tov, stored.fta].every((value) => Number.isFinite(Number(value)))
			? Number((Number(stored.fga) - Number(stored.oreb) + Number(stored.tov) + 0.44 * Number(stored.fta)).toFixed(2))
			: null;
		const poss = candidateValue(statistics, fieldCandidates.possessions);
		const off = candidateValue(statistics, fieldCandidates.offensiveRating);
		const def = candidateValue(statistics, fieldCandidates.defensiveRating);
		const net = candidateValue(statistics, fieldCandidates.netRating);
		const pace = candidateValue(statistics, fieldCandidates.pace);
		teams.push({
			teamId: String(side.teamId ?? ''), teamTricode: side.teamTricode ?? null,
			possessions: poss, pace, offensiveRating: off, defensiveRating: def, netRating: net,
			storedPoints: points,
			offensiveRatingRecomputed: poss?.number > 0 && points !== null ? Number((100 * points / poss.number).toFixed(3)) : null,
			offensiveRatingResidual: poss?.number > 0 && points !== null && off?.number !== null
				? Number((100 * points / poss.number - off.number).toFixed(3)) : null,
			netRatingResidual: off?.number !== null && def?.number !== null && net?.number !== null
				? Number((off.number - def.number - net.number).toFixed(3)) : null,
			boxPossessions,
			possessionResidual: boxPossessions !== null && poss?.number !== null
				? Number((boxPossessions - poss.number).toFixed(2)) : null,
			boxOffensiveRating: boxPossessions > 0 && points !== null ? Number((100 * points / boxPossessions).toFixed(3)) : null,
		});
	}
	const sharedPossession = teams.length === 2 && teams[0].possessions?.number !== null
		&& teams[0].possessions?.number === teams[1].possessions?.number;
	report.providerNative = {
		fieldsPresent: {
			possessions: teams.every((team) => team.possessions?.number !== null),
			pace: teams.every((team) => team.pace?.number !== null),
			offensiveRating: teams.every((team) => team.offensiveRating?.number !== null),
			defensiveRating: teams.every((team) => team.defensiveRating?.number !== null),
			netRating: teams.every((team) => team.netRating?.number !== null),
		},
		units: 'points per 100 possessions; possessions are a game-level team total',
		queryScope: 'one game, both team rows, request without season/season-type filtering',
		sharedPossession,
		teams,
	};
	return report;
}

const reports = [];
for (const league of leagues) {
	const gameIds = await fs.access(league.databasePath).then(() => completedGameIds(league.databasePath, sampleSize)).catch(() => []);
	if (gameIds.length === 0) {
		reports.push({ league: league.code, databasePath: path.relative(root, league.databasePath), error: 'no completed games in the local catalog' });
		continue;
	}
	const games = [];
	for (const gameId of gameIds) games.push(await probeGame(league, gameId));
	const captured = games.filter((game) => game.retrieval === 'captured');
	const allFields = captured.length > 0 && captured.every((game) => Object.values(game.providerNative.fieldsPresent).every(Boolean));
	const comparedTeams = captured.flatMap((game) => game.providerNative.teams).filter((team) => team.possessionResidual !== null);
	const residuals = comparedTeams.map((team) => Math.abs(team.possessionResidual)).sort((a, b) => a - b);
	const ratingResiduals = comparedTeams.filter((team) => team.boxOffensiveRating !== null && team.offensiveRating?.number !== null)
		.map((team) => Math.abs(team.boxOffensiveRating - team.offensiveRating.number)).sort((a, b) => a - b);
	const mean = (values) => values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2)) : null;
	reports.push({
		league: league.code, databasePath: path.relative(root, league.databasePath),
		sampleSize: gameIds.length, capturedGames: captured.length,
		gamesWithAllProviderFields: captured.filter((game) => Object.values(game.providerNative.fieldsPresent).every(Boolean)).length,
		fieldsPresentInEveryCapture: allFields,
		possessionScope: {
			sharedGames: captured.filter((game) => game.providerNative.sharedPossession).length,
			teamSpecificGames: captured.filter((game) => !game.providerNative.sharedPossession).length,
			interpretation: 'Team rows publish their own possession count where the two values differ, so a single game-level possession value must not be substituted for both teams.',
		},
		boxComparison: {
			comparedTeamRows: residuals.length,
			meanAbsolutePossessionResidual: mean(residuals),
			maxAbsolutePossessionResidual: residuals.length ? residuals.at(-1) : null,
			teamRowsWithinOnePossession: residuals.filter((value) => value <= 1).length,
			meanAbsoluteOffensiveRatingResidual: mean(ratingResiduals),
			maxAbsoluteOffensiveRatingResidual: ratingResiduals.length ? Number(ratingResiduals.at(-1).toFixed(3)) : null,
		},
		interpretation: captured.length === 0
			? 'No capture succeeded, so field availability is unproven: a retrieval blocker, not evidence the source lacks the field.'
			: allFields
				? 'The official game-level advanced box score publishes provider-native possessions and ratings on every captured game; keep them as a separate source series, not as a replacement for the box estimate.'
				: 'Some captured games omit a provider-native rating field; record the omission per game and do not infer the field from another league.',
		games,
	});
}

const output = { auditVersion: 'provider-native-ratings-discovery-v1', generatedAt: new Date().toISOString(),
	timeoutMs, sampleSize, reports };
const serialized = JSON.stringify(output, null, 2);
console.log(serialized);
if (reportArg) {
	const reportPath = path.resolve(reportArg.slice('--report='.length));
	await fs.mkdir(path.dirname(reportPath), { recursive: true });
	await fs.writeFile(reportPath, serialized, { flag: 'wx' });
}
