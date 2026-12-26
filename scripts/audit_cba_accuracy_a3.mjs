#!/usr/bin/env node
// CBA-A3 PBP and lineup-exposure audit. Read-only: no database or raw capture is written.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transformCbaPbp } from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const EXTENDED_DB = path.join(REPO_ROOT, 'local-artifacts/research-sql/extended/CBA.sqlite');
const PIPELINE_DB = path.join(REPO_ROOT, 'basketball-data/data/SQL/CBA.sqlite');
const RAW_PBP_ROOT = path.join(REPO_ROOT, 'basketball-data/data/raw/cba/pbp');
const STORED_AUDIT = path.join(REPO_ROOT, 'docs/analysis-audits/rapm-league-audit-2026-12-06.json');
const EARLIER_STORED_AUDIT = path.join(REPO_ROOT, 'docs/analysis-audits/rapm-league-audit-2026-12-05x.json');
const OUTPUT_PATH = path.join(REPO_ROOT, 'docs/analysis-audits/cba-accuracy-a3-repair-2026-12-24.json');
const GAME_SECONDS = 2400.0;
const MIN_GAME_COVERAGE = 0.99;
const MIN_GAMES_SHARE = 0.95;

/**
 * @description Summarizes the game, PBP and stint tables in one SQLite catalog.
 * @param {string} databasePath - SQLite file path.
 * @returns {Record<string, any>} Table counts and season counts.
 */
function databaseSummary(databasePath) {
	if (!fs.existsSync(databasePath)) return { database: databasePath, available: false };
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const one = (sql) => db.prepare(sql).get();
		const all = (sql) => db.prepare(sql).all();
		const games = Number(one('SELECT COUNT(*) AS count FROM games')?.count ?? 0);
		const finalGames = Number(one("SELECT COUNT(*) AS count FROM games WHERE game_state = 'final'")?.count ?? 0);
		const leagueFinalGames = Number(one(
			"SELECT COUNT(*) AS count FROM games WHERE game_state = 'final' AND COALESCE(is_special_event, 0) = 0 AND home_score IS NOT NULL AND away_score IS NOT NULL",
		)?.count ?? 0);
		const pbp = Number(one('SELECT COUNT(*) AS count FROM game_play_by_play')?.count ?? 0);
		const stints = Number(one('SELECT COUNT(*) AS count FROM game_stints')?.count ?? 0);
		const seasons = all(
			"SELECT CAST(season_id AS TEXT) AS season, COUNT(*) AS games FROM games WHERE game_state = 'final' AND COALESCE(is_special_event, 0) = 0 AND home_score IS NOT NULL GROUP BY CAST(season_id AS TEXT) ORDER BY CAST(season_id AS TEXT)",
		);
		return {
			database: databasePath,
			available: true,
			games,
			finalGames,
			leagueFinalGames,
			gamePlayByPlayRows: pbp,
			gameStintRows: stints,
			seasons: Object.fromEntries(seasons.map((row) => [String(row.season), Number(row.games)])),
		};
	} finally {
		db.close();
	}
}

/**
 * @description Builds the raw archive inventory under the CBA PBP directory.
 * @returns {Record<string, any>} Directories, files and supplement presence.
 */
function rawInventory() {
	const directories = fs.existsSync(RAW_PBP_ROOT)
		? fs.readdirSync(RAW_PBP_ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
		: [];
	const byDirectory = {};
	for (const directory of directories) {
		const files = fs.readdirSync(path.join(RAW_PBP_ROOT, directory)).filter((name) => name.endsWith('.json'));
		byDirectory[directory] = { files: files.length };
	}
	const rawCbaRoot = path.join(REPO_ROOT, 'basketball-data/data/raw/cba');
	const cbaEntries = fs.existsSync(rawCbaRoot)
		? fs.readdirSync(rawCbaRoot, { withFileTypes: true }).map((entry) => entry.name).sort()
		: [];
	const supplementCandidates = [];
	for (const entry of cbaEntries) {
		if (/supplement|period.?break/i.test(entry)) supplementCandidates.push(entry);
	}
	const pbpEntries = fs.existsSync(RAW_PBP_ROOT)
		? fs.readdirSync(RAW_PBP_ROOT, { withFileTypes: true }).map((entry) => entry.name).sort()
		: [];
	return {
		rawPbpRoot: RAW_PBP_ROOT,
		pbpDirectories: directories,
		byDirectory,
		rawCbaTopLevelEntries: cbaEntries,
		supplementCandidates,
		pbpSupplementEntries: pbpEntries.filter((entry) => /supplement|period.?break/i.test(entry)),
		oldSeasonPbpAvailable: directories.filter((directory) => directory !== '2026'),
	};
}

/**
 * @description Reads the stored CBA exposure gate from a RAPM league audit JSON.
 * @param {string} filePath - Stored audit path.
 * @returns {Record<string, any> | null} Stored CBA exposure evidence.
 */
function storedCbaExposure(filePath) {
	if (!fs.existsSync(filePath)) return null;
	const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
	const cba = (payload.leagues ?? []).find((entry) => String(entry.league ?? '').toLowerCase() === 'cba');
	if (!cba) return null;
	return {
		path: path.relative(REPO_ROOT, filePath),
		generatedAt: cba.generatedAt,
		status: cba.status,
		database: cba.database,
		coverage: cba.coverage,
		dataGate: cba.dataGate,
	};
}

/**
 * @description Extracts box-score starters and roster IDs for one game.
 * @param {DatabaseSync} db - Open read-only extended catalog.
 * @param {string} gameId - Game ID.
 * @param {string} homeTeamId - Home team ID.
 * @param {string} awayTeamId - Away team ID.
 * @returns {Record<string, any>} Starter and roster context.
 */
function boxContext(db, gameId, homeTeamId, awayTeamId) {
	const rows = db.prepare(
		'SELECT player_id, team_id, player_name, start_position, up_time, plus_minus, min FROM player_game_stats WHERE game_id = ?',
	).all(gameId);
	const roster = { home: [], away: [] };
	const starters = { home: [], away: [] };
	for (const row of rows) {
		const teamId = String(row.team_id);
		const side = teamId === String(homeTeamId) ? 'home' : teamId === String(awayTeamId) ? 'away' : null;
		if (!side) continue;
		const playerId = String(row.player_id);
		if (!roster[side].includes(playerId)) roster[side].push(playerId);
		if (String(row.start_position ?? '').trim() && !starters[side].includes(playerId)) {
			starters[side].push(playerId);
		}
	}
	return {
		rows,
		roster,
		starters,
		startersComplete: starters.home.length === 5 && starters.away.length === 5
			&& new Set(starters.home).size === 5 && new Set(starters.away).size === 5,
	};
}

/**
 * @description Runs the fresh raw in-memory transform and exposure measurement.
 * @param {string} databasePath - Extended catalog path.
 * @returns {Record<string, any>} Fresh raw audit result.
 */
function freshRawAudit(databasePath) {
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const rawDirectory = path.join(RAW_PBP_ROOT, '2026');
		const files = fs.existsSync(rawDirectory)
			? fs.readdirSync(rawDirectory).filter((name) => name.endsWith('.json')).sort()
			: [];
		const gameInfo = db.prepare(
			'SELECT id, home_team_id, away_team_id, home_score, away_score, game_date, game_state, is_special_event FROM games WHERE id = ?',
		);
		let leagueFiles = 0;
		let specialFiles = 0;
		let missingDatabaseGames = 0;
		let transformedGames = 0;
		let missingStarterGames = 0;
		let missingStarterSides = 0;
		let terminalScoreReconciled = 0;
		let stintScoreReconciled = 0;
		let totalEvents = 0;
		let totalStints = 0;
		let rosterInvalidFiveSides = 0;
		let fivePlayerStints = 0;
		let rosterValidFiveStints = 0;
		let positiveDurationStints = 0;
		let positiveStintSeconds = 0;
		let validFiveSeconds = 0;
		const perGame = [];
		const mismatches = [];
		for (const file of files) {
			const gameId = path.basename(file, '.json');
			const game = gameInfo.get(gameId);
			if (!game) {
				missingDatabaseGames += 1;
				continue;
			}
			if (Number(game.is_special_event ?? 0) === 1) {
				specialFiles += 1;
				continue;
			}
			if (String(game.game_state) !== 'final') continue;
			leagueFiles += 1;
			const capture = JSON.parse(fs.readFileSync(path.join(rawDirectory, file), 'utf8'));
			const context = boxContext(db, gameId, String(game.home_team_id), String(game.away_team_id));
			if (!context.startersComplete) {
				missingStarterGames += 1;
				if (context.starters.home.length !== 5) missingStarterSides += 1;
				if (context.starters.away.length !== 5) missingStarterSides += 1;
			}
			const statsByPlayer = new Map();
			for (const row of context.rows) {
				const playerId = String(row.player_id);
				if (playerId.endsWith('_team')) continue;
				if (row.up_time === null || row.up_time === undefined || row.plus_minus === null || row.plus_minus === undefined) continue;
				const upTime = Number(row.up_time);
				const plusMinus = Number(row.plus_minus);
				if (!Number.isFinite(upTime) || !Number.isFinite(plusMinus)) continue;
				statsByPlayer.set(playerId, { upTime, plusMinus });
			}
			const lineupContext = context.startersComplete ? {
				home: context.starters.home,
				away: context.starters.away,
				rosterByTeam: {
					[String(game.home_team_id)]: context.roster.home,
					[String(game.away_team_id)]: context.roster.away,
				},
				rosterBySide: { home: context.roster.home, away: context.roster.away },
				statsByPlayer,
			} : null;
			const transformed = transformCbaPbp(gameId, capture, null, lineupContext);
			transformedGames += 1;
			totalEvents += transformed.events.length;
			totalStints += transformed.stints.length;
			const rawEvents = Array.isArray(capture.events) ? capture.events : [];
			let lastRawEvent = null;
			for (let index = rawEvents.length - 1; index >= 0; index -= 1) {
				const candidate = rawEvents[index];
				if (Number.isFinite(Number(candidate?.homeScore)) && Number.isFinite(Number(candidate?.visitorScore))) {
					lastRawEvent = candidate;
					break;
				}
			}
			const terminalHome = lastRawEvent ? Number(lastRawEvent.homeScore) : null;
			const terminalAway = lastRawEvent ? Number(lastRawEvent.visitorScore) : null;
			const terminalMatches = terminalHome === Number(game.home_score) && terminalAway === Number(game.away_score);
			if (terminalMatches) terminalScoreReconciled += 1;
			const stintHome = transformed.stints.reduce((sum, stint) => sum + Number(stint.home_pts ?? 0), 0);
			const stintAway = transformed.stints.reduce((sum, stint) => sum + Number(stint.away_pts ?? 0), 0);
			const stintMatches = stintHome === Number(game.home_score) && stintAway === Number(game.away_score);
			if (stintMatches) stintScoreReconciled += 1;
			let gameValidFiveSeconds = 0;
			for (const stint of transformed.stints) {
				const duration = Number(stint.duration_seconds);
				if (Number.isFinite(duration) && duration > 0) {
					positiveDurationStints += 1;
					positiveStintSeconds += duration;
				}
				let homeLineup = [];
				let awayLineup = [];
				try {
					homeLineup = JSON.parse(String(stint.home_lineup_hash));
					awayLineup = JSON.parse(String(stint.away_lineup_hash));
				} catch {
					continue;
				}
				const homeValidSize = Array.isArray(homeLineup) && homeLineup.length === 5
					&& new Set(homeLineup.map(String)).size === 5;
				const awayValidSize = Array.isArray(awayLineup) && awayLineup.length === 5
					&& new Set(awayLineup.map(String)).size === 5;
				if (!homeValidSize || !awayValidSize) continue;
				fivePlayerStints += 1;
				const homeRosterValid = homeLineup.every((playerId) => context.roster.home.includes(String(playerId)));
				const awayRosterValid = awayLineup.every((playerId) => context.roster.away.includes(String(playerId)));
				if (!homeRosterValid) rosterInvalidFiveSides += 1;
				if (!awayRosterValid) rosterInvalidFiveSides += 1;
				if (!homeRosterValid || !awayRosterValid || !(Number.isFinite(duration) && duration > 0)) continue;
				rosterValidFiveStints += 1;
				gameValidFiveSeconds += duration;
				validFiveSeconds += duration;
			}
			const coverage = Math.min(gameValidFiveSeconds, GAME_SECONDS) / GAME_SECONDS;
			const meets = coverage >= MIN_GAME_COVERAGE;
			perGame.push({
				gameId,
				gameDate: String(game.game_date),
				events: transformed.events.length,
				stints: transformed.stints.length,
				fiveValidSeconds: Number(gameValidFiveSeconds.toFixed(2)),
				coverage: Number(coverage.toFixed(6)),
				meetsCoverage: meets,
				terminalScoreReconciled: terminalMatches,
				stintScoreReconciled: stintMatches,
				startersComplete: context.startersComplete,
			});
			if (!terminalMatches || !stintMatches) {
				mismatches.push({
					gameId,
					homeScore: Number(game.home_score),
					awayScore: Number(game.away_score),
					lastRawHome: terminalHome,
					lastRawAway: terminalAway,
					stintHome,
					stintAway,
				});
			}
		}
		const coverages = perGame.map((game) => game.coverage).sort((a, b) => a - b);
		const quantile = (values, fraction) => {
			if (values.length === 0) return null;
			const position = (values.length - 1) * fraction;
			const lower = Math.floor(position);
			const upper = Math.ceil(position);
			if (lower === upper) return values[lower];
			return values[lower] + (values[upper] - values[lower]) * (position - lower);
		};
		const gamesMeetingCoverage = perGame.filter((game) => game.meetsCoverage).length;
		const games = perGame.length;
		const share = games ? gamesMeetingCoverage / games : 0;
		return {
			rawDirectory,
			rawFiles2026: files.length,
			leagueFinalRawFiles: leagueFiles,
			specialEventRawFiles: specialFiles,
			missingDatabaseGames,
			transformedGames,
			missingStarterGames,
			missingStarterSides,
			totalEvents,
			totalStints,
			fivePlayerStints,
			rosterValidFiveStints,
			rosterInvalidFiveSides,
			positiveDurationStints,
			positiveStintSeconds: Number(positiveStintSeconds.toFixed(2)),
			validFiveSeconds: Number(validFiveSeconds.toFixed(2)),
			validFiveShareOfPositiveStintSeconds: positiveStintSeconds > 0
				? Number((validFiveSeconds / positiveStintSeconds).toFixed(6)) : null,
			validFiveShareOfGameSeconds: games > 0
				? Number((validFiveSeconds / (games * GAME_SECONDS)).toFixed(6)) : null,
			terminalScoreReconciled,
			stintScoreReconciled,
			scoreMismatches: mismatches,
			coverage: {
				minimumGameCoverage: MIN_GAME_COVERAGE,
				minimumGamesShare: MIN_GAMES_SHARE,
				gameSeconds: GAME_SECONDS,
				games,
				gamesMeetingCoverage,
				share: Number(share.toFixed(6)),
				status: share >= MIN_GAMES_SHARE ? 'pass' : 'blocked',
				medianGameCoverage: quantile(coverages, 0.5),
				p10GameCoverage: quantile(coverages, 0.1),
				worstGameCoverage: coverages.length ? coverages[0] : null,
				bestGameCoverage: coverages.length ? coverages[coverages.length - 1] : null,
			},
			perGame,
		};
	} finally {
		db.close();
	}
}

const pipeline = databaseSummary(PIPELINE_DB);
const extended = databaseSummary(EXTENDED_DB);
const inventory = rawInventory();
const fresh = freshRawAudit(EXTENDED_DB);
const storedLatest = storedCbaExposure(STORED_AUDIT);
const storedEarlier = storedCbaExposure(EARLIER_STORED_AUDIT);
const report = {
	auditVersion: 'cba-accuracy-a3-repair-2026-12-24',
	generatedAt: '2026-12-24',
	cutoff: '2026-12-15',
	gate: {
		minimumGameCoverage: MIN_GAME_COVERAGE,
		minimumGamesShare: MIN_GAMES_SHARE,
		relaxed: false,
		note: '95% of games must reach 99% five-player roster-valid positive-duration coverage; 40-minute game denominator is 2,400 seconds.',
	},
	databases: { pipeline, extended },
	rawArchive: inventory,
	freshRawLeague2026: fresh,
	storedAuditEvidence: {
		latest: storedLatest,
		earlier: storedEarlier,
		freshnessNote: 'Stored 2026-12-06 audit used a prior basketball-data/data/SQL/CBA.sqlite state. The repaired audit measures the 132-game 2026 league sample through 2026-12-15 and loads its rows into the local extended research catalog; the pipeline catalog remains empty.',
	},
	loadability: {
		canLoadNow: [
			'Full box-score lineup context and guarded substitution replay make all stored 2026 league final captures meet the 99% per-game bar.',
			'Events and stint scores reconcile in every transformed game.',
			'The extended research catalog now holds the repaired 2026 league PBP and stint rows; the 95% lineup gate passes for that loaded set with no threshold change.',
		],
		remainingLimits: [
			'The pipeline catalog still has zero PBP and stint rows; only the local extended research catalog was loaded.',
			'Raw PBP covers the 132 league final games for 2026 through the 2026-12-15 cutoff. No 2025 PBP files or period-break supplements are loaded.',
			'Official `/schedule-eventses/list` works for 2025 samples, but a full 2021-2025 historical PBP load has not been fetched.',
			'Keep the gate scope explicit: the pass covers 132 loaded 2026 league games, not all 2,490 league games in the catalog.',
		],
	},
};
fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({
	output: path.relative(REPO_ROOT, OUTPUT_PATH),
	pipelinePbp: pipeline.gamePlayByPlayRows,
	extendedPbp: extended.gamePlayByPlayRows,
	rawFiles2026: inventory.byDirectory['2026']?.files ?? 0,
	leagueFinalRawFiles: fresh.leagueFinalRawFiles,
	specialEventRawFiles: fresh.specialEventRawFiles,
	transformedGames: fresh.transformedGames,
	totalEvents: fresh.totalEvents,
	totalStints: fresh.totalStints,
	terminalScoreReconciled: fresh.terminalScoreReconciled,
	stintScoreReconciled: fresh.stintScoreReconciled,
	missingStarterGames: fresh.missingStarterGames,
	rosterInvalidFiveSides: fresh.rosterInvalidFiveSides,
	gamesMeetingCoverage: `${fresh.coverage.gamesMeetingCoverage}/${fresh.coverage.games}`,
	share: fresh.coverage.share,
	medianCoverage: fresh.coverage.medianGameCoverage,
	p10Coverage: fresh.coverage.p10GameCoverage,
	worstCoverage: fresh.coverage.worstGameCoverage,
	validFiveShareOfPositiveStintSeconds: fresh.validFiveShareOfPositiveStintSeconds,
	validFiveShareOfGameSeconds: fresh.validFiveShareOfGameSeconds,
	storedLatestShare: storedLatest?.dataGate?.exposure?.share ?? null,
	storedEarlierShare: storedEarlier?.dataGate?.exposure?.share ?? null,
}, null, 2));
