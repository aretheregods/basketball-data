#!/usr/bin/env node
/**
 * @file build_nba_lineup_stints.mjs
 * @description Rebuilds NBA lineup stints from existing raw PBP payloads.
 *
 * Writes only new tables to the extended NBA catalog:
 * - game_stints_rebuilt
 * - game_stint_audit_rebuilt
 *
 * The original analysis tables stay unchanged. Protocol:
 * docs/nba-lineup-stint-build-protocol.md.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	NBA_UP_TIME_TOLERANCE_SECONDS,
	transformNbaPbp
} from '../src/scrapers/nba/pbp/NbaPbpTransformer.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const DATABASE = path.join(REPO_ROOT, 'local-artifacts/research-sql/extended/NBA.sqlite');
const AUDIT_PATH = path.join(REPO_ROOT, 'docs/analysis-audits/nba-lineup-stint-build-2026-12-24.json');
const PROTOCOL_PATH = path.join(REPO_ROOT, 'docs/nba-lineup-stint-build-protocol.md');
const SEASONS = ['2022', '2023', '2024', '2025', '2026'];
const REGULATION_SECONDS = 2880;
const REGULATION_PERIOD_SECONDS = 720;
const OVERTIME_PERIOD_SECONDS = 300;
const MIN_GAME_COVERAGE = 0.99;
const MIN_GAMES_SHARE = 0.95;
const BOX_TEAM_TOLERANCE_SECONDS = 10;

const AUDIT_COLUMNS = [
	'game_id', 'season_id', 'game_date', 'source_payload', 'source_provider',
	'payload_folder', 'home_team_id', 'away_team_id', 'catalog_home_score',
	'catalog_away_score', 'event_count', 'stint_count', 'stint_home_pts',
	'stint_away_pts', 'expected_seconds', 'stint_seconds', 'five_player_stints',
	'non_five_stints', 'unknown_player_stints', 'five_player_seconds',
	'five_player_share', 'regulation_coverage_share', 'lineup_anomaly',
	'lineup_gate_pass', 'lineup_resolution', 'lineup_resolution_reason',
	'box_minutes_match', 'final_score_matches', 'duration_matches',
	'event_final_matches', 'period_scores_match', 'period_boundaries_complete', 'status'
];

/**
 * @param {string} filePath - File to hash.
 * @returns {string} Lowercase SHA-256 digest.
 */
function sha256File(filePath) {
	return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * @param {unknown} value - Lineup hash value from the transformer.
 * @returns {string[]} Parsed player ids, or an empty list.
 */
function parseLineup(value) {
	if (typeof value !== 'string') return [];
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
	} catch {
		return [];
	}
}

/**
 * @param {string[]} lineup - Player ids.
 * @param {Set<string>} roster - Box roster ids for that side.
 * @returns {boolean} True when the lineup has five distinct, known, non-placeholder ids.
 */
function isCleanFive(lineup, roster) {
	return lineup.length === 5
		&& new Set(lineup).size === 5
		&& lineup.every((player) => player !== '' && player !== '0' && roster.has(player));
}

/**
 * @param {number} maxPeriod - Highest played period.
 * @returns {number} Expected game duration in seconds.
 */
function expectedSecondsForPeriods(maxPeriod) {
	return Math.min(maxPeriod, 4) * REGULATION_PERIOD_SECONDS
		+ Math.max(0, maxPeriod - 4) * OVERTIME_PERIOD_SECONDS;
}

/**
 * @param {Array<Record<string, any>>} rows - Player-game box rows.
 * @param {string} homeTeamId - Catalog home team id.
 * @param {string} awayTeamId - Catalog away team id.
 * @returns {{valid: boolean, context: Object|null, rosters: {home: Set<string>, away: Set<string>}, boxPlayerSeconds: {home: number, away: number}}} Lineup context and box time.
 */
function buildLineupContext(rows, homeTeamId, awayTeamId) {
	const rosters = { home: new Set(), away: new Set() };
	const rosterEntries = { home: [], away: [] };
	const starters = { home: [], away: [] };
	const statsByPlayer = new Map();
	const boxPlayerSeconds = { home: 0, away: 0 };
	for (const row of rows) {
		const teamId = String(row.team_id);
		const side = teamId === homeTeamId ? 'home' : teamId === awayTeamId ? 'away' : null;
		if (!side) continue;
		const playerId = String(row.player_id);
		if (!playerId || playerId === '0' || playerId.endsWith('_team')) continue;
		if (!rosters[side].has(playerId)) {
			rosters[side].add(playerId);
			rosterEntries[side].push({
				id: playerId,
				player_id: playerId,
				name: String(row.player_name || '')
			});
		}
		if (String(row.start_position || '').trim() && !starters[side].includes(playerId)) {
			starters[side].push(playerId);
		}
		const rawMin = row.min;
		const minutes = rawMin === null || rawMin === undefined || String(rawMin).trim() === ''
			? null
			: Number(rawMin);
		const upTime = Number.isFinite(minutes) ? minutes * 60 : 0;
		statsByPlayer.set(playerId, { upTime });
		boxPlayerSeconds[side] += upTime;
	}
	const validSize = (list) => list.length === 5 && new Set(list).size === 5;
	const startersValid = validSize(starters.home) && validSize(starters.away)
		&& starters.home.every((id) => rosters.home.has(id))
		&& starters.away.every((id) => rosters.away.has(id));
	const context = startersValid
		? {
			home: starters.home,
			away: starters.away,
			homeTeamId,
			awayTeamId,
			rosterByTeam: {
				[homeTeamId]: rosterEntries.home,
				[awayTeamId]: rosterEntries.away
			},
			statsByPlayer
		}
		: null;
	return { valid: startersValid, context, rosters, boxPlayerSeconds };
}

/**
 * @param {DatabaseSync} db - Open database.
 * @returns {Record<string, number>} Row counts for protected original tables.
 */
function protectedTableCounts(db) {
	const tables = [
		'games',
		'player_game_stats',
		'team_game_stats',
		'players',
		'teams',
		'competitions',
		'game_play_by_play',
		'game_stints'
	];
	const counts = {};
	for (const table of tables) {
		counts[table] = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
	}
	return counts;
}

/**
 * @returns {{files: number, bySeason: Record<string, number>}} Raw JSON file inventory.
 */
function rawFileInventory() {
	const bySeason = {};
	let files = 0;
	for (const season of SEASONS) {
		const directory = path.join(REPO_ROOT, 'basketball-data/data/raw/nba/pbp', season);
		const count = fs.existsSync(directory)
			? fs.readdirSync(directory).filter((entry) => entry.endsWith('.json')).length
			: 0;
		bySeason[season] = count;
		files += count;
	}
	return { files, bySeason };
}

const startedAt = new Date().toISOString();
const dbHashBefore = sha256File(DATABASE);
const protocolHash = sha256File(PROTOCOL_PATH);
const rawInventory = rawFileInventory();

const db = new DatabaseSync(DATABASE);
const games = db.prepare(`
	SELECT id, season_id, game_date, home_team_id, away_team_id, home_score, away_score
	FROM games
	WHERE game_state = 'final'
	ORDER BY id
`).all();
const statsStmt = db.prepare(`
	SELECT player_id, player_name, team_id, start_position, min
	FROM player_game_stats
	WHERE game_id = ?
`);
const originalCountsBefore = protectedTableCounts(db);

db.exec('DROP TABLE IF EXISTS game_stints_rebuilt');
db.exec('DROP TABLE IF EXISTS game_stint_audit_rebuilt');
db.exec(`
	CREATE TABLE game_stints_rebuilt (
		stint_id TEXT PRIMARY KEY,
		game_id TEXT NOT NULL,
		competition_id TEXT,
		period INTEGER NOT NULL,
		start_clock TEXT NOT NULL,
		end_clock TEXT NOT NULL,
		duration_seconds REAL NOT NULL,
		home_lineup_hash TEXT NOT NULL,
		away_lineup_hash TEXT NOT NULL,
		home_pts INTEGER NOT NULL,
		away_pts INTEGER NOT NULL,
		possessions REAL NOT NULL,
		possession_source TEXT NOT NULL DEFAULT 'formula-estimate'
	)
`);
db.exec(`
	CREATE TABLE game_stint_audit_rebuilt (
		game_id TEXT PRIMARY KEY,
		season_id TEXT NOT NULL,
		game_date TEXT,
		source_payload TEXT,
		source_provider TEXT,
		payload_folder TEXT,
		home_team_id TEXT,
		away_team_id TEXT,
		catalog_home_score INTEGER,
		catalog_away_score INTEGER,
		event_count INTEGER NOT NULL,
		stint_count INTEGER NOT NULL,
		stint_home_pts INTEGER NOT NULL,
		stint_away_pts INTEGER NOT NULL,
		expected_seconds REAL NOT NULL,
		stint_seconds REAL NOT NULL,
		five_player_stints INTEGER NOT NULL,
		non_five_stints INTEGER NOT NULL,
		unknown_player_stints INTEGER NOT NULL,
		five_player_seconds REAL NOT NULL,
		five_player_share REAL NOT NULL,
		regulation_coverage_share REAL NOT NULL,
		lineup_anomaly INTEGER NOT NULL,
		lineup_gate_pass INTEGER NOT NULL,
		lineup_resolution TEXT NOT NULL,
		lineup_resolution_reason TEXT,
		box_minutes_match INTEGER,
		final_score_matches INTEGER NOT NULL,
		duration_matches INTEGER NOT NULL,
		event_final_matches INTEGER,
		period_scores_match INTEGER,
		period_boundaries_complete INTEGER NOT NULL,
		status TEXT NOT NULL
	)
`);

const insertStint = db.prepare(`
	INSERT INTO game_stints_rebuilt (
		stint_id, game_id, competition_id, period, start_clock, end_clock,
		duration_seconds, home_lineup_hash, away_lineup_hash, home_pts,
		away_pts, possessions, possession_source
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertAudit = db.prepare(`
	INSERT INTO game_stint_audit_rebuilt (${AUDIT_COLUMNS.join(', ')})
	VALUES (${AUDIT_COLUMNS.map(() => '?').join(', ')})
`);

const statKeys = [
	'finalGames', 'pbpGames', 'missingPayloadGames', 'stints', 'events',
	'fivePlayerStints', 'nonFiveStints', 'unknownPlayerStints', 'fivePlayerSeconds',
	'stintSeconds', 'expectedSeconds', 'gamesMeetingGate', 'scoreMismatchGames',
	'durationMismatchGames', 'eventFinalMismatchGames', 'periodScoreMismatchGames',
	'periodBoundaryIncompleteGames', 'lineupAnomalyGames', 'boxMinutesMismatchGames',
	'solvedGames', 'unresolvedGames', 'missingContextGames', 'providerPossessionGames'
];
const seasonStats = {};
for (const season of SEASONS) {
	seasonStats[season] = Object.fromEntries(statKeys.map((key) => [key, 0]));
	seasonStats[season].bySource = {};
}
for (const game of games) seasonStats[String(game.season_id)].finalGames += 1;

const details = {
	missingPayloadGameIds: [],
	blockedGames: [],
	missingContextGameIds: [],
	unresolvedGameIds: [],
	nonFivePositiveDurationGames: [],
	eventFinalMismatchGameIds: [],
	periodScoreMismatchGameIds: [],
	periodBoundaryIncompleteGameIds: [],
	lineupResolutionReasons: {}
};

db.exec('BEGIN');
try {
	let processed = 0;
	for (const game of games) {
		const season = String(game.season_id);
		const gameId = String(game.id);
		const payloadPath = path.join(
			REPO_ROOT, 'basketball-data/data/raw/nba/pbp', season, `${gameId}.json`
		);
		let raw = null;
		if (fs.existsSync(payloadPath)) {
			try {
				raw = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
			} catch {
				raw = null;
			}
		}
		if (!raw || !Array.isArray(raw.actions) || raw.actions.length === 0) {
			seasonStats[season].missingPayloadGames += 1;
			details.missingPayloadGameIds.push(gameId);
			continue;
		}

		const homeTeamId = String(game.home_team_id);
		const awayTeamId = String(game.away_team_id);
		const boxRows = statsStmt.all(gameId);
		const lineupContext = buildLineupContext(boxRows, homeTeamId, awayTeamId);
		const sourceProvider = String(raw.source || (raw.resultSets ? 'nba_stats_api' : 'nba_cdn'));
		const result = transformNbaPbp(
			gameId,
			raw,
			`NBA${season}`,
			lineupContext.context
		);
		let lineupResolution = result.lineupResolution;
		let lineupResolutionReason = result.lineupResolutionReason;
		if (!lineupContext.valid) {
			lineupResolution = 'not-requested';
			lineupResolutionReason = 'missing_box_context';
			details.missingContextGameIds.push(gameId);
		}
		const { events, stints } = result;

		let fivePlayerStints = 0;
		let nonFiveStints = 0;
		let unknownPlayerStints = 0;
		let fivePlayerSeconds = 0;
		let stintSeconds = 0;
		let stintHomePts = 0;
		let stintAwayPts = 0;
		let positiveDurationNonFive = false;
		let providerPossession = false;
		const periodPoints = {};
		let maxStintPeriod = 0;
		for (const stint of stints) {
			const homeLineup = parseLineup(stint.home_lineup_hash);
			const awayLineup = parseLineup(stint.away_lineup_hash);
			const homeFive = isCleanFive(homeLineup, lineupContext.rosters.home);
			const awayFive = isCleanFive(awayLineup, lineupContext.rosters.away);
			const homeKnown = homeLineup.every((player) => lineupContext.rosters.home.has(player));
			const awayKnown = awayLineup.every((player) => lineupContext.rosters.away.has(player));
			const valid = homeFive && awayFive && homeKnown && awayKnown;
			const duration = Number(stint.duration_seconds) || 0;
			if (valid) {
				fivePlayerStints += 1;
				fivePlayerSeconds += duration;
			} else {
				if (!homeFive || !awayFive) nonFiveStints += 1;
				if (!homeKnown || !awayKnown) unknownPlayerStints += 1;
				if (duration > 0 && (!homeFive || !awayFive)) positiveDurationNonFive = true;
			}
			stintSeconds += duration;
			stintHomePts += Number(stint.home_pts) || 0;
			stintAwayPts += Number(stint.away_pts) || 0;
			const period = Number(stint.period) || 1;
			maxStintPeriod = Math.max(maxStintPeriod, period);
			const bucket = periodPoints[period] ?? { home: 0, away: 0 };
			bucket.home += Number(stint.home_pts) || 0;
			bucket.away += Number(stint.away_pts) || 0;
			periodPoints[period] = bucket;
			if (stint.possession_source === 'provider-marker') providerPossession = true;

			insertStint.run(
				stint.stint_id,
				stint.game_id,
				stint.competition_id,
				stint.period,
				stint.start_clock,
				stint.end_clock,
				stint.duration_seconds,
				stint.home_lineup_hash,
				stint.away_lineup_hash,
				stint.home_pts,
				stint.away_pts,
				stint.possessions,
				String(stint.possession_source || 'formula-estimate')
			);
		}

		const maxPeriod = Math.max(
			maxStintPeriod,
			0,
			...events.map((event) => Number(event.period) || 0)
		);
		const expectedSeconds = expectedSecondsForPeriods(maxPeriod);
		const finalScoreMatches = stintHomePts === Number(game.home_score)
			&& stintAwayPts === Number(game.away_score);
		const durationMatches = Math.abs(stintSeconds - expectedSeconds) < 0.01;
		const fivePlayerShare = expectedSeconds > 0 ? fivePlayerSeconds / expectedSeconds : 0;
		const regulationCoverageShare = Math.min(fivePlayerSeconds / REGULATION_SECONDS, 1);
		const lineupGatePass = lineupResolution === 'box-minutes-solver'
			&& regulationCoverageShare >= MIN_GAME_COVERAGE
			&& finalScoreMatches && durationMatches;
		const lineupAnomaly = nonFiveStints > 0 || unknownPlayerStints > 0;

		const lastEventByPeriod = new Map();
		const periodStarts = new Set();
		const periodEnds = new Set();
		for (const event of events) {
			const eventType = Number(event.event_type);
			const period = Number(event.period);
			if (eventType === 12 && Number.isFinite(period)) periodStarts.add(period);
			if (eventType === 13 && Number.isFinite(period)) periodEnds.add(period);
			if (!Number.isFinite(period) || period < 1) continue;
			lastEventByPeriod.set(period, event);
		}
		const finalEvent = lastEventByPeriod.get(maxPeriod) || events.at(-1) || null;
		const eventFinalMatches = finalEvent
			? Number(finalEvent.home_score) === Number(game.home_score)
				&& Number(finalEvent.away_score) === Number(game.away_score)
			: null;
		let periodScoresMatch = null;
		let cumulativeHome = 0;
		let cumulativeAway = 0;
		let periodCheckAvailable = maxPeriod > 0;
		let periodCheckMatched = true;
		for (let period = 1; period <= maxPeriod; period += 1) {
			const bucket = periodPoints[period] ?? { home: 0, away: 0 };
			cumulativeHome += bucket.home;
			cumulativeAway += bucket.away;
			const periodEnd = lastEventByPeriod.get(period);
			if (!periodEnd) {
				periodCheckAvailable = false;
				break;
			}
			if (Number(periodEnd.home_score) !== cumulativeHome
				|| Number(periodEnd.away_score) !== cumulativeAway) {
				periodCheckMatched = false;
			}
		}
		if (periodCheckAvailable) periodScoresMatch = periodCheckMatched ? 1 : 0;
		let periodBoundariesComplete = maxPeriod > 0;
		for (let period = 1; period <= maxPeriod; period += 1) {
			if (!periodStarts.has(period) || !periodEnds.has(period)) {
				periodBoundariesComplete = false;
				break;
			}
		}
		let boxMinutesMatch = 0;
		if (boxRows.length > 0) {
			const expectedPlayerSeconds = expectedSeconds * 5;
			boxMinutesMatch = Math.abs(lineupContext.boxPlayerSeconds.home - expectedPlayerSeconds)
				<= BOX_TEAM_TOLERANCE_SECONDS
				&& Math.abs(lineupContext.boxPlayerSeconds.away - expectedPlayerSeconds)
				<= BOX_TEAM_TOLERANCE_SECONDS
				? 1 : 0;
		}

		let status = 'ok';
		if (!finalScoreMatches || !durationMatches) {
			status = 'blocked_score_or_duration';
		} else if (!lineupGatePass) {
			if (!lineupContext.valid) status = 'blocked_missing_box_context';
			else if (lineupResolution !== 'box-minutes-solver') status = 'blocked_lineup_resolution';
			else status = 'blocked_lineup_coverage';
		} else if (lineupAnomaly) {
			status = 'ok_with_lineup_anomaly';
		}

		const auditValues = [
			gameId,
			season,
			game.game_date ?? null,
			path.relative(REPO_ROOT, payloadPath),
			sourceProvider,
			season,
			homeTeamId,
			awayTeamId,
			Number(game.home_score),
			Number(game.away_score),
			events.length,
			stints.length,
			stintHomePts,
			stintAwayPts,
			expectedSeconds,
			stintSeconds,
			fivePlayerStints,
			nonFiveStints,
			unknownPlayerStints,
			fivePlayerSeconds,
			fivePlayerShare,
			regulationCoverageShare,
			lineupAnomaly ? 1 : 0,
			lineupGatePass ? 1 : 0,
			lineupResolution,
			lineupResolutionReason,
			boxMinutesMatch,
			finalScoreMatches ? 1 : 0,
			durationMatches ? 1 : 0,
			eventFinalMatches === null ? null : (eventFinalMatches ? 1 : 0),
			periodScoresMatch,
			periodBoundariesComplete ? 1 : 0,
			status
		];
		insertAudit.run(...auditValues);

		const stats = seasonStats[season];
		stats.pbpGames += 1;
		stats.stints += stints.length;
		stats.events += events.length;
		stats.fivePlayerStints += fivePlayerStints;
		stats.nonFiveStints += nonFiveStints;
		stats.unknownPlayerStints += unknownPlayerStints;
		stats.fivePlayerSeconds += fivePlayerSeconds;
		stats.stintSeconds += stintSeconds;
		stats.expectedSeconds += expectedSeconds;
		stats.bySource[sourceProvider] = (stats.bySource[sourceProvider] || 0) + 1;
		if (lineupGatePass) stats.gamesMeetingGate += 1;
		if (!finalScoreMatches) stats.scoreMismatchGames += 1;
		if (!durationMatches) stats.durationMismatchGames += 1;
		if (eventFinalMatches === null || eventFinalMatches === false) {
			stats.eventFinalMismatchGames += 1;
			details.eventFinalMismatchGameIds.push(gameId);
		}
		if (periodScoresMatch === 0) {
			stats.periodScoreMismatchGames += 1;
			details.periodScoreMismatchGameIds.push(gameId);
		}
		if (!periodBoundariesComplete) {
			stats.periodBoundaryIncompleteGames += 1;
			details.periodBoundaryIncompleteGameIds.push(gameId);
		}
		if (lineupAnomaly) stats.lineupAnomalyGames += 1;
		if (positiveDurationNonFive) details.nonFivePositiveDurationGames.push(gameId);
		if (boxMinutesMatch === 0) stats.boxMinutesMismatchGames += 1;
		if (lineupResolution === 'box-minutes-solver') stats.solvedGames += 1;
		else if (lineupResolution === 'unresolved') stats.unresolvedGames += 1;
		if (!lineupContext.valid) stats.missingContextGames += 1;
		if (providerPossession) stats.providerPossessionGames += 1;
		if (!lineupGatePass) {
			details.blockedGames.push(gameId);
			if (lineupResolution === 'unresolved') details.unresolvedGameIds.push(gameId);
			const reasonKey = `${lineupResolution}:${lineupResolutionReason || 'none'}`;
			details.lineupResolutionReasons[reasonKey] = (details.lineupResolutionReasons[reasonKey] || 0) + 1;
		}

		processed += 1;
		if (processed % 500 === 0) {
			console.log(`Built ${processed}/${games.length} games...`);
		}
	}
	db.exec('COMMIT');
} catch (error) {
	db.exec('ROLLBACK');
	db.close();
	throw error;
}

const originalCountsAfter = protectedTableCounts(db);
const rebuiltStints = Number(db.prepare('SELECT COUNT(*) AS count FROM game_stints_rebuilt').get().count);
const rebuiltAudits = Number(db.prepare('SELECT COUNT(*) AS count FROM game_stint_audit_rebuilt').get().count);
db.close();

const totals = Object.fromEntries(statKeys.map((key) => [key, 0]));
totals.bySource = {};
for (const season of SEASONS) {
	const stats = seasonStats[season];
	for (const key of statKeys) {
		if (key === 'finalGames') continue;
		totals[key] += stats[key] ?? 0;
	}
	for (const [source, count] of Object.entries(stats.bySource)) {
		totals.bySource[source] = (totals.bySource[source] || 0) + count;
	}
}
totals.finalGames = games.length;
const bySeason = {};
for (const season of SEASONS) {
	const stats = seasonStats[season];
	bySeason[season] = {
		...stats,
		fivePlayerShare: stats.expectedSeconds > 0 ? stats.fivePlayerSeconds / stats.expectedSeconds : 0,
		lineupGateShare: stats.pbpGames > 0 ? stats.gamesMeetingGate / stats.pbpGames : 0,
		fullCatalogPbpShare: stats.finalGames > 0 ? stats.pbpGames / stats.finalGames : 0,
		solvedShare: stats.pbpGames > 0 ? stats.solvedGames / stats.pbpGames : 0
	};
}
const gamesMeetingGateShare = totals.pbpGames > 0 ? totals.gamesMeetingGate / totals.pbpGames : 0;
const solvedShare = totals.pbpGames > 0 ? totals.solvedGames / totals.pbpGames : 0;
const lineupGateStatus = gamesMeetingGateShare >= MIN_GAMES_SHARE
	&& totals.scoreMismatchGames === 0
	&& totals.durationMismatchGames === 0
	&& totals.eventFinalMismatchGames === 0
	? 'pass'
	: 'blocked';

const dbHashAfter = sha256File(DATABASE);
const audit = {
	auditVersion: 'nba-lineup-stint-build-v1',
	startedAt,
	generatedAt: new Date().toISOString(),
	database: path.relative(REPO_ROOT, DATABASE),
	databaseSha256Before: dbHashBefore,
	databaseSha256After: dbHashAfter,
	protocol: path.relative(REPO_ROOT, PROTOCOL_PATH),
	protocolSha256: protocolHash,
	source: {
		payloadRoots: SEASONS.map((season) => `basketball-data/data/raw/nba/pbp/${season}`),
		rawJsonFiles: rawInventory.files,
		rawJsonFilesBySeason: rawInventory.bySeason,
		finalGames: games.length,
		pbpGames: totals.pbpGames,
		missingPayloadGames: totals.missingPayloadGames,
		missingPayloadBySeason: Object.fromEntries(
			SEASONS.map((season) => [season, seasonStats[season].missingPayloadGames])
		),
		bySource: totals.bySource,
		unusedRawFiles: {
			count: rawInventory.files - totals.pbpGames,
			note: 'Raw files outside the final catalog or without actions are not built.'
		}
	},
	solver: {
		boxSecondsPerMinute: 60,
		toleranceSeconds: NBA_UP_TIME_TOLERANCE_SECONDS,
		regulationPeriodSeconds: REGULATION_PERIOD_SECONDS,
		overtimePeriodSeconds: OVERTIME_PERIOD_SECONDS,
		minimumGameCoverage: MIN_GAME_COVERAGE,
		minimumGamesShare: MIN_GAMES_SHARE,
		boxTeamToleranceSeconds: BOX_TEAM_TOLERANCE_SECONDS,
		periodScoreRule: 'Cumulative stint points at each period end must equal the cumulative transformed event score at that period end.'
	},
	tables: {
		game_stints_rebuilt: rebuiltStints,
		game_stint_audit_rebuilt: rebuiltAudits
	},
	originalTableCountsBefore: originalCountsBefore,
	originalTableCountsAfter: originalCountsAfter,
	originalTablesUnchanged: JSON.stringify(originalCountsBefore) === JSON.stringify(originalCountsAfter),
	totals,
	bySeason,
	verification: {
		finalScoreMismatchGames: totals.scoreMismatchGames,
		durationMismatchGames: totals.durationMismatchGames,
		eventFinalMismatchGames: totals.eventFinalMismatchGames,
		periodScoreMismatchGames: totals.periodScoreMismatchGames,
		periodBoundaryIncompleteGames: totals.periodBoundaryIncompleteGames,
		periodHeaderIncompleteGames: totals.periodBoundaryIncompleteGames,
		boxMinutesMismatchGames: totals.boxMinutesMismatchGames,
		lineupGate: {
			status: lineupGateStatus,
			games: totals.pbpGames,
			gamesMeetingGate: totals.gamesMeetingGate,
			share: gamesMeetingGateShare,
			minimumShare: MIN_GAMES_SHARE,
			minimumGameCoverage: MIN_GAME_COVERAGE,
			gameSeconds: REGULATION_SECONDS,
			solvedGames: totals.solvedGames,
			unresolvedGames: totals.unresolvedGames,
			solvedShare,
			missingContextGames: totals.missingContextGames,
			providerPossessionGames: totals.providerPossessionGames,
			lineupResolutionReasons: details.lineupResolutionReasons,
			blockedGames: details.blockedGames,
			unresolvedGameIds: details.unresolvedGameIds,
			missingContextGameIds: details.missingContextGameIds,
			nonFivePositiveDurationGames: details.nonFivePositiveDurationGames,
			nonFiveStints: totals.nonFiveStints,
			nonFiveGames: totals.lineupAnomalyGames,
			unknownPlayerStints: totals.unknownPlayerStints
		},
		fullCatalogPbpShare: totals.pbpGames / games.length,
		missingPayloadGameCount: details.missingPayloadGameIds.length,
		eventFinalMismatchGameIds: details.eventFinalMismatchGameIds,
		periodScoreMismatchGameIds: details.periodScoreMismatchGameIds,
		periodBoundaryIncompleteGameIds: details.periodBoundaryIncompleteGameIds
	},
	boundary: 'Research data build only. No artifact promotion, no candidate serving, no commit, push or deploy.'
};

fs.writeFileSync(AUDIT_PATH, `${JSON.stringify(audit, null, 2)}\n`);
console.log(JSON.stringify({
	audit: path.relative(REPO_ROOT, AUDIT_PATH),
	tables: audit.tables,
	originalTablesUnchanged: audit.originalTablesUnchanged,
	totals: {
		finalGames: totals.finalGames,
		pbpGames: totals.pbpGames,
		missingPayloadGames: totals.missingPayloadGames,
		stints: totals.stints,
		fivePlayerStints: totals.fivePlayerStints,
		nonFiveStints: totals.nonFiveStints,
		unknownPlayerStints: totals.unknownPlayerStints,
		gamesMeetingGate: totals.gamesMeetingGate,
		lineupGateShare: gamesMeetingGateShare,
		solvedShare,
		lineupGateStatus,
		scoreMismatchGames: totals.scoreMismatchGames,
		durationMismatchGames: totals.durationMismatchGames,
		eventFinalMismatchGames: totals.eventFinalMismatchGames,
		periodScoreMismatchGames: totals.periodScoreMismatchGames,
		periodBoundaryIncompleteGames: totals.periodBoundaryIncompleteGames,
		boxMinutesMismatchGames: totals.boxMinutesMismatchGames,
		blockedGames: details.blockedGames,
		unresolvedGameIds: details.unresolvedGameIds,
		missingContextGameIds: details.missingContextGameIds,
		nonFivePositiveDurationGames: details.nonFivePositiveDurationGames
	}
}, null, 2));
