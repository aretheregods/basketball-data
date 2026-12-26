#!/usr/bin/env node
/**
 * @file build_bleague_lineup_stints.mjs
 * @description Rebuilds B.League lineup stints from existing raw PBP payloads.
 *
 * Writes only new tables to the extended B.League catalog:
 * - game_stints_rebuilt
 * - game_stint_audit_rebuilt
 *
 * The original analysis tables stay unchanged. Protocol:
 * docs/bleague-lineup-stint-build-protocol.md.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transformBLeaguePbp } from '../src/scrapers/bleague/pbp/BLeaguePbpTransformer.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const DATABASE = path.join(REPO_ROOT, 'local-artifacts/research-sql/extended/BLEAGUE.sqlite');
const AUDIT_PATH = path.join(REPO_ROOT, 'docs/analysis-audits/bleague-lineup-stint-build-2026-12-24.json');
const PROTOCOL_PATH = path.join(REPO_ROOT, 'docs/bleague-lineup-stint-build-protocol.md');
const SEASONS = ['2021', '2022', '2023', '2024', '2025', '2026'];
const REGULATION_SECONDS = 2400;
const MIN_GAME_COVERAGE = 0.99;
const MIN_GAMES_SHARE = 0.95;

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
 * @returns {boolean} True when the lineup has five distinct, non-placeholder ids.
 */
function isCleanFive(lineup) {
	return lineup.length === 5
		&& new Set(lineup).size === 5
		&& lineup.every((player) => player !== '' && player !== '0');
}

/**
 * @param {Record<string, any>} raw - Raw payload.
 * @param {string} key - Box side ('HomeBoxscores' or 'AwayBoxscores').
 * @returns {Set<string>} Non-empty player ids on that side.
 */
function boxRoster(raw, key) {
	const rows = Array.isArray(raw?.[key]) ? raw[key] : [];
	const roster = new Set();
	for (const row of rows) {
		const playerId = row?.PlayerID;
		if (playerId === null || playerId === undefined) continue;
		const value = String(playerId).trim();
		if (value && !value.endsWith('_team')) roster.add(value);
	}
	return roster;
}

/**
 * @param {Record<string, any>} raw - Raw payload.
 * @returns {Record<string, {home: number, away: number}> | null} Raw quarter points, or null.
 */
function rawQuarters(raw) {
	const game = raw?.Game ?? {};
	const quarters = [];
	for (let period = 1; period <= 4; period += 1) {
		const home = Number(game[`HomeTeamScore0${period}`]);
		const away = Number(game[`AwayTeamScore0${period}`]);
		if (!Number.isFinite(home) || !Number.isFinite(away)
			|| game[`HomeTeamScore0${period}`] === null
			|| game[`AwayTeamScore0${period}`] === null) {
			return null;
		}
		quarters.push({ home, away });
	}
	return quarters;
}

/**
 * @returns {Record<string, number>} Row counts for protected original tables.
 * @param {DatabaseSync} db - Open database.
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

const startedAt = new Date().toISOString();
const dbHashBefore = sha256File(DATABASE);
const protocolHash = sha256File(PROTOCOL_PATH);

const payloadFiles = new Map();
for (const season of SEASONS) {
	const directory = path.join(REPO_ROOT, 'basketball-data/data/raw/bleague', season, 'payloads');
	if (!fs.existsSync(directory)) continue;
	for (const name of fs.readdirSync(directory).filter((entry) => entry.endsWith('.json')).sort()) {
		const key = name.replace(/\.json$/, '');
		const list = payloadFiles.get(key) ?? [];
		list.push({ file: path.join(directory, name), folder: season });
		payloadFiles.set(key, list);
	}
}

const db = new DatabaseSync(DATABASE);
const games = db.prepare(`
	SELECT id, season_id, game_date, home_team_id, away_team_id, home_score, away_score
	FROM games
	WHERE game_state = 'final'
	ORDER BY id
`).all();
const gamesByKey = new Map();
for (const game of games) {
	const key = String(game.id).split('_').pop();
	gamesByKey.set(key, game);
}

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
		final_score_matches INTEGER NOT NULL,
		duration_matches INTEGER NOT NULL,
		event_final_matches INTEGER,
		period_header_complete INTEGER NOT NULL,
		period_scores_match INTEGER,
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
	INSERT INTO game_stint_audit_rebuilt (
		game_id, season_id, game_date, source_payload, payload_folder,
		home_team_id, away_team_id, catalog_home_score, catalog_away_score,
		event_count, stint_count, stint_home_pts, stint_away_pts,
		expected_seconds, stint_seconds, five_player_stints, non_five_stints,
		unknown_player_stints, five_player_seconds, five_player_share,
		regulation_coverage_share, lineup_anomaly, lineup_gate_pass,
		final_score_matches, duration_matches, event_final_matches,
		period_header_complete, period_scores_match, status
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const seasonStats = {};
for (const season of SEASONS) {
	seasonStats[season] = {
		finalGames: 0,
		pbpGames: 0,
		missingPayloadGames: 0,
		stints: 0,
		events: 0,
		fivePlayerStints: 0,
		nonFiveStints: 0,
		unknownPlayerStints: 0,
		fivePlayerSeconds: 0,
		stintSeconds: 0,
		expectedSeconds: 0,
		gamesMeetingGate: 0,
		scoreMismatchGames: 0,
		durationMismatchGames: 0,
		eventFinalMismatchGames: 0,
		periodHeaderIncompleteGames: 0,
		periodScoreMismatchGames: 0,
		lineupAnomalyGames: 0,
		payloadFolderSeasonMismatchGames: 0
	};
}
const details = {
	duplicateScheduleKeys: new Set(),
	duplicatePayloadsIdentical: new Set(),
	duplicatePayloadConflicts: new Set(),
	missingPayloadGameIds: [],
	blockedGames: [],
	eventFinalMismatchGameIds: [],
	periodHeaderIncompleteGameIds: [],
	periodScoreMismatchGameIds: [],
	payloadFolderMismatchGameIds: [],
	nonFivePositiveDurationGames: []
};
let duplicatePayloadFolderMismatches = 0;
for (const game of games) seasonStats[String(game.season_id)].finalGames += 1;

db.exec('BEGIN');
try {
	let processed = 0;
	for (const game of games) {
		const season = String(game.season_id);
		const key = String(game.id).split('_').pop();
		const candidates = payloadFiles.get(key) ?? [];
		let selected = null;
		if (candidates.length > 0) {
			selected = candidates.find((entry) => entry.folder === season) ?? candidates[0];
			if (candidates.length > 1) {
				details.duplicateScheduleKeys.add(key);
				const hashes = candidates.map((entry) => sha256File(entry.file));
				if (new Set(hashes).size === 1) details.duplicatePayloadsIdentical.add(key);
				else {
					duplicatePayloadFolderMismatches += 1;
					if (!candidates.some((entry) => entry.folder === season)) details.duplicatePayloadConflicts.add(key);
				}
			}
		}
		let raw = null;
		if (selected) {
			try {
				raw = JSON.parse(fs.readFileSync(selected.file, 'utf8'));
			} catch {
				raw = null;
			}
		}
		if (!raw || !Array.isArray(raw.PlayByPlays) || raw.PlayByPlays.length === 0) {
			seasonStats[season].missingPayloadGames += 1;
			details.missingPayloadGameIds.push(String(game.id));
			continue;
		}

		if (selected.folder !== season) {
			seasonStats[season].payloadFolderSeasonMismatchGames += 1;
			details.payloadFolderMismatchGameIds.push(String(game.id));
		}

		const homeRoster = boxRoster(raw, 'HomeBoxscores');
		const awayRoster = boxRoster(raw, 'AwayBoxscores');
		const { events, stints } = transformBLeaguePbp(
			String(game.id),
			raw,
			`BLEAGUE${season}`,
			{ homeTeamId: String(game.home_team_id), awayTeamId: String(game.away_team_id) }
		);

		let fivePlayerStints = 0;
		let nonFiveStints = 0;
		let unknownPlayerStints = 0;
		let fivePlayerSeconds = 0;
		let stintSeconds = 0;
		let stintHomePts = 0;
		let stintAwayPts = 0;
		let positiveDurationNonFive = false;
		const periodPoints = {};
		for (const stint of stints) {
			const homeLineup = parseLineup(stint.home_lineup_hash);
			const awayLineup = parseLineup(stint.away_lineup_hash);
			const homeFive = isCleanFive(homeLineup);
			const awayFive = isCleanFive(awayLineup);
			const homeKnown = homeLineup.every((player) => homeRoster.has(player));
			const awayKnown = awayLineup.every((player) => awayRoster.has(player));
			const valid = homeFive && awayFive && homeKnown && awayKnown;
			if (valid) {
				fivePlayerStints += 1;
				fivePlayerSeconds += Number(stint.duration_seconds) || 0;
			} else {
				if (!homeFive || !awayFive) nonFiveStints += 1;
				if (!homeKnown || !awayKnown) unknownPlayerStints += 1;
				if ((Number(stint.duration_seconds) || 0) > 0 && (!homeFive || !awayFive)) {
					positiveDurationNonFive = true;
				}
			}
			const duration = Number(stint.duration_seconds) || 0;
			stintSeconds += duration;
			stintHomePts += Number(stint.home_pts) || 0;
			stintAwayPts += Number(stint.away_pts) || 0;
			const period = Number(stint.period) || 1;
			const bucket = periodPoints[period] ?? { home: 0, away: 0 };
			bucket.home += Number(stint.home_pts) || 0;
			bucket.away += Number(stint.away_pts) || 0;
			periodPoints[period] = bucket;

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
				'formula-estimate'
			);
		}

		const maxPeriod = Math.max(0, ...events.map((event) => Number(event.period) || 0));
		const expectedSeconds = Math.min(maxPeriod, 4) * 600 + Math.max(0, maxPeriod - 4) * 300;
		const finalScoreMatches = stintHomePts === Number(game.home_score)
			&& stintAwayPts === Number(game.away_score);
		const durationMatches = Math.abs(stintSeconds - expectedSeconds) < 0.01;
		const fivePlayerShare = expectedSeconds > 0 ? fivePlayerSeconds / expectedSeconds : 0;
		const regulationCoverageShare = Math.min(fivePlayerSeconds / REGULATION_SECONDS, 1);
		const lineupGatePass = regulationCoverageShare >= MIN_GAME_COVERAGE
			&& finalScoreMatches && durationMatches;
		const lineupAnomaly = nonFiveStints > 0 || unknownPlayerStints > 0;

		const gameEnd = [...events].reverse().find((event) => event.event_type === 'GAME_END') ?? null;
		const eventFinalMatches = gameEnd
			? Number(gameEnd.home_score) === Number(game.home_score)
				&& Number(gameEnd.away_score) === Number(game.away_score)
			: null;

		const quarters = rawQuarters(raw);
		let periodScoresMatch = null;
		if (quarters) {
			let homeCumulative = 0;
			let awayCumulative = 0;
			let stintHomeCumulative = 0;
			let stintAwayCumulative = 0;
			let matches = true;
			for (let period = 1; period <= 4; period += 1) {
				homeCumulative += quarters[period - 1].home;
				awayCumulative += quarters[period - 1].away;
				const bucket = periodPoints[period] ?? { home: 0, away: 0 };
				stintHomeCumulative += bucket.home;
				stintAwayCumulative += bucket.away;
				if (stintHomeCumulative !== homeCumulative || stintAwayCumulative !== awayCumulative) {
					matches = false;
				}
			}
			periodScoresMatch = matches ? 1 : 0;
		}

		let status = 'ok';
		if (!finalScoreMatches || !durationMatches) status = 'blocked_score_or_duration';
		else if (!lineupGatePass) status = 'blocked_lineup_coverage';
		else if (lineupAnomaly) status = 'ok_with_lineup_anomaly';

		insertAudit.run(
			String(game.id),
			season,
			game.game_date ?? null,
			path.relative(REPO_ROOT, selected.file),
			selected.folder,
			game.home_team_id ?? null,
			game.away_team_id ?? null,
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
			finalScoreMatches ? 1 : 0,
			durationMatches ? 1 : 0,
			eventFinalMatches === null ? null : (eventFinalMatches ? 1 : 0),
			quarters ? 1 : 0,
			periodScoresMatch,
			status
		);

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
		if (lineupGatePass) stats.gamesMeetingGate += 1;
		if (!finalScoreMatches) stats.scoreMismatchGames += 1;
		if (!durationMatches) stats.durationMismatchGames += 1;
		if (eventFinalMatches === null || eventFinalMatches === false) {
			stats.eventFinalMismatchGames += 1;
			details.eventFinalMismatchGameIds.push(String(game.id));
		}
		if (!quarters) {
			stats.periodHeaderIncompleteGames += 1;
			details.periodHeaderIncompleteGameIds.push(String(game.id));
		} else if (periodScoresMatch === 0) {
			stats.periodScoreMismatchGames += 1;
			details.periodScoreMismatchGameIds.push(String(game.id));
		}
		if (lineupAnomaly) stats.lineupAnomalyGames += 1;
		if (positiveDurationNonFive) details.nonFivePositiveDurationGames.push(String(game.id));
		if (!lineupGatePass) details.blockedGames.push(String(game.id));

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

const totals = {
	finalGames: games.length,
	pbpGames: 0,
	missingPayloadGames: 0,
	stints: 0,
	events: 0,
	fivePlayerStints: 0,
	nonFiveStints: 0,
	unknownPlayerStints: 0,
	fivePlayerSeconds: 0,
	stintSeconds: 0,
	expectedSeconds: 0,
	gamesMeetingGate: 0,
	scoreMismatchGames: 0,
	durationMismatchGames: 0,
	eventFinalMismatchGames: 0,
	periodHeaderIncompleteGames: 0,
	periodScoreMismatchGames: 0,
	lineupAnomalyGames: 0,
	payloadFolderSeasonMismatchGames: 0
};
for (const season of SEASONS) {
	for (const key of Object.keys(totals)) {
		if (key === 'finalGames') continue;
		totals[key] += seasonStats[season][key] ?? 0;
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
		fullCatalogPbpShare: stats.finalGames > 0 ? stats.pbpGames / stats.finalGames : 0
	};
}
const gamesMeetingGateShare = totals.pbpGames > 0 ? totals.gamesMeetingGate / totals.pbpGames : 0;
const lineupGateStatus = gamesMeetingGateShare >= MIN_GAMES_SHARE
	&& totals.scoreMismatchGames === 0
	&& totals.durationMismatchGames === 0
	&& totals.eventFinalMismatchGames === 0
	? 'pass'
	: 'blocked';

const dbHashAfter = sha256File(DATABASE);
const audit = {
	auditVersion: 'bleague-lineup-stint-build-v1',
	startedAt,
	generatedAt: new Date().toISOString(),
	database: path.relative(REPO_ROOT, DATABASE),
	databaseSha256Before: dbHashBefore,
	databaseSha256After: dbHashAfter,
	protocol: path.relative(REPO_ROOT, PROTOCOL_PATH),
	protocolSha256: protocolHash,
	source: {
		payloadRoots: SEASONS.map((season) => `basketball-data/data/raw/bleague/${season}/payloads`),
		payloadFiles: [...payloadFiles.values()].reduce((total, list) => total + list.length, 0),
		finalGames: games.length,
		pbpGames: totals.pbpGames,
		missingPayloadGames: totals.missingPayloadGames,
		missingPayloadBySeason: Object.fromEntries(
			SEASONS.map((season) => [season, seasonStats[season].missingPayloadGames])
		),
		duplicateScheduleKeys: details.duplicateScheduleKeys.size,
		duplicatePayloadsIdentical: details.duplicatePayloadsIdentical.size,
		duplicatePayloadConflicts: details.duplicatePayloadConflicts.size,
		duplicatePayloadFolderMismatches,
		payloadFolderSeasonMismatchGames: totals.payloadFolderSeasonMismatchGames
	},
	tables: {
		game_stints_rebuilt: rebuiltStints,
		game_stint_audit_rebuilt: rebuiltAudits
	},
	originalTableCountsBefore: originalCountsBefore,
	originalTableCountsAfter: originalCountsAfter,
	originalTablesUnchanged: JSON.stringify(originalCountsBefore) === JSON.stringify(originalCountsAfter),
	scoreRule: {
		description: 'Non-administrative rows set the running score; substitution scores are ignored; a first-row PERIOD_START correction sets the period score; other administrative rows update the running score only when neither side moves backwards.',
		staleScoreExamples: ['BLEAGUE2021_7601', 'BLEAGUE2022_500048', 'BLEAGUE2022_500624']
	},
	totals,
	bySeason,
	verification: {
		finalScoreMismatchGames: totals.scoreMismatchGames,
		durationMismatchGames: totals.durationMismatchGames,
		eventFinalMismatchGames: totals.eventFinalMismatchGames,
		periodHeaderIncompleteGames: totals.periodHeaderIncompleteGames,
		periodScoreMismatchGames: totals.periodScoreMismatchGames,
		lineupGate: {
			status: lineupGateStatus,
			games: totals.pbpGames,
			gamesMeetingGate: totals.gamesMeetingGate,
			share: gamesMeetingGateShare,
			minimumShare: MIN_GAMES_SHARE,
			minimumGameCoverage: MIN_GAME_COVERAGE,
			gameSeconds: REGULATION_SECONDS,
			blockedGames: details.blockedGames,
			nonFivePositiveDurationGames: details.nonFivePositiveDurationGames,
			nonFiveStints: totals.nonFiveStints,
			nonFiveGames: totals.lineupAnomalyGames,
			unknownPlayerStints: totals.unknownPlayerStints
		},
		fullCatalogPbpShare: totals.pbpGames / games.length,
		missingPayloadGameCount: details.missingPayloadGameIds.length,
		eventFinalMismatchGameIds: details.eventFinalMismatchGameIds,
		periodHeaderIncompleteGameIds: details.periodHeaderIncompleteGameIds,
		periodScoreMismatchGameIds: details.periodScoreMismatchGameIds
	},
	boundary: 'Research data build only. No artifact promotion, no serving, no commit, push or deploy.'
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
		lineupGateStatus,
		scoreMismatchGames: totals.scoreMismatchGames,
		durationMismatchGames: totals.durationMismatchGames,
		eventFinalMismatchGames: totals.eventFinalMismatchGames,
		periodScoreMismatchGames: totals.periodScoreMismatchGames,
		periodHeaderIncompleteGames: totals.periodHeaderIncompleteGames,
		blockedGames: details.blockedGames,
		nonFivePositiveDurationGames: details.nonFivePositiveDurationGames
	}
}, null, 2));
