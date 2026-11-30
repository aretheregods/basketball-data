#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function finite(value) {
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

/**
 * Reconciles B.League's normalized PBP scoreboard, stint totals, game duration, and
 * formula-based possession estimates for a selected season.
 * @param {import('node:sqlite').DatabaseSync} db - Open league SQLite database.
 * @param {string} season - Catalog season to inspect.
 * @returns {{auditVersion: string, season: string, summary: Record<string, number>, failures: Array<Record<string, string|number>>}}
 */
export function auditBLeaguePbpDatabase(db, season = '2026') {
	const games = db.prepare(`SELECT g.id,g.home_team_id,g.away_team_id,g.home_score,g.away_score
		FROM games g WHERE g.season_id=?
		AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=g.id) ORDER BY g.id`).all(season);
	const eventRows = db.prepare(`SELECT game_id,period,event_type,home_score,away_score FROM game_play_by_play
		WHERE game_id IN (SELECT id FROM games WHERE season_id=?)`).all(season);
	const stintRows = db.prepare(`SELECT game_id,period,duration_seconds,home_pts,away_pts,possessions FROM game_stints
		WHERE game_id IN (SELECT id FROM games WHERE season_id=?)`).all(season);
	const teamRows = db.prepare(`SELECT game_id,team_id,fga,oreb,tov,fta FROM team_game_stats WHERE season=?`).all(season);
	const eventsByGame = groupBy(eventRows, (row) => String(row.game_id));
	const stintsByGame = groupBy(stintRows, (row) => String(row.game_id));
	const teamsByGameAndTeam = new Map(teamRows.map((row) => [`${row.game_id}:${row.team_id}`, row]));
	const failures = [];
	let eventScoreReconciled = 0;
	let stintScoreReconciled = 0;
	let durationReconciled = 0;
	let possessionCompared = 0;
	const possessionDifferences = [];

	for (const game of games) {
		const gameId = String(game.id);
		const events = eventsByGame.get(gameId) || [];
		const stints = stintsByGame.get(gameId) || [];
		const eventScoreMatches = events.some((row) => row.event_type === 'GAME_END'
			&& finite(row.home_score) === finite(game.home_score)
			&& finite(row.away_score) === finite(game.away_score));
		if (eventScoreMatches) eventScoreReconciled++;
		else failures.push({ gameId, reason: 'event_score_mismatch' });

		const stintHome = sum(stints, 'home_pts');
		const stintAway = sum(stints, 'away_pts');
		if (stints.length > 0 && stintHome === finite(game.home_score) && stintAway === finite(game.away_score)) {
			stintScoreReconciled++;
		} else failures.push({ gameId, reason: 'stint_score_mismatch' });

		const finalPeriod = Math.max(0, ...events.map((row) => finite(row.period) || 0));
		const expectedSeconds = Math.min(finalPeriod, 4) * 600 + Math.max(0, finalPeriod - 4) * 300;
		const actualSeconds = stints.reduce((total, row) => total + (finite(row.duration_seconds) || 0), 0);
		if (finalPeriod > 0 && Math.abs(actualSeconds - expectedSeconds) < 0.01) durationReconciled++;
		else failures.push({ gameId, reason: 'duration_mismatch', expectedSeconds, actualSeconds });

		const home = teamsByGameAndTeam.get(`${gameId}:${game.home_team_id}`);
		const away = teamsByGameAndTeam.get(`${gameId}:${game.away_team_id}`);
		if (!home || !away || stints.length === 0) continue;
		const boxPossessions = boxPossessionEstimate(home) + boxPossessionEstimate(away);
		const stintPossessions = sum(stints, 'possessions');
		if (boxPossessions === null || stintPossessions === null) continue;
		possessionCompared++;
		possessionDifferences.push(Math.abs(boxPossessions - stintPossessions));
	}

	const sortedDifferences = [...possessionDifferences].sort((a, b) => a - b);
	return {
		auditVersion: 'bleague-pbp-reconciliation-v1', season,
		summary: {
			gamesWithPbp: games.length,
			eventScoreReconciled,
			stintScoreReconciled,
			durationReconciled,
			possessionCompared,
			meanAbsolutePossessionDifference: average(possessionDifferences),
			medianAbsolutePossessionDifference: sortedDifferences.length
				? sortedDifferences[Math.floor(sortedDifferences.length / 2)] : 0,
			maxAbsolutePossessionDifference: Math.max(0, ...possessionDifferences),
			possessionDifferencesWithin1: possessionDifferences.filter((difference) => difference <= 1).length,
			possessionDifferencesWithin2: possessionDifferences.filter((difference) => difference <= 2).length,
		},
		failures,
	};
}

/** @param {Array<Record<string, unknown>>} rows - Rows to group. @param {(row: Record<string, unknown>) => string} keyOf - Group key selector. @returns {Map<string, Array<Record<string, unknown>>>} Grouped rows. */
function groupBy(rows, keyOf) {
	const groups = new Map();
	for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) || []), row]);
	return groups;
}

/** @param {Array<Record<string, unknown>>} rows - Numeric rows. @param {string} field - Numeric field to sum. @returns {number|null} Sum or null if an input is missing. */
function sum(rows, field) {
	let total = 0;
	for (const row of rows) {
		const value = finite(row[field]);
		if (value === null) return null;
		total += value;
	}
	return rows.length ? total : null;
}

/** @param {Record<string, unknown>} row - Team box-score row. @returns {number|null} Box-estimated possessions. */
function boxPossessionEstimate(row) {
	const fga = finite(row.fga), oreb = finite(row.oreb), tov = finite(row.tov), fta = finite(row.fta);
	return fga === null || oreb === null || tov === null || fta === null
		? null : fga - oreb + tov + 0.44 * fta;
}

/** @param {number[]} values - Numeric observations. @returns {number} Arithmetic mean or zero for no observations. */
function average(values) {
	return values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0;
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const repositoryRoot = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(repositoryRoot, 'data/SQL/BLEAGUE.sqlite'));
	const season = process.argv[3] || '2026';
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const report = auditBLeaguePbpDatabase(db, season);
		console.log(JSON.stringify({ database: databasePath, ...report }, null, 2));
		if (report.failures.length) process.exitCode = 1;
	} finally { db.close(); }
}
