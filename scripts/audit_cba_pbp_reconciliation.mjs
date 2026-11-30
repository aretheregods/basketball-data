#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function finite(value) {
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function total(rows, field) {
	let result = 0;
	for (const row of rows) {
		const value = finite(row[field]);
		if (value === null) return null;
		result += value;
	}
	return rows.length ? result : null;
}

function boxPossessions(row) {
	const fga = finite(row.fga), oreb = finite(row.oreb), tov = finite(row.tov), fta = finite(row.fta);
	return [fga, oreb, tov, fta].some((value) => value === null)
		? null : fga - oreb + tov + (0.44 * fta);
}

function clockSeconds(value) {
	if (typeof value !== 'string') return null;
	const parts = value.split(':').map(Number);
	if (parts.length !== 2 || parts.some((part) => !Number.isFinite(part))) return null;
	return (parts[0] * 60) + parts[1];
}

/**
 * Audits CBA final scoreboard, summed stint points, 40-minute FIBA clock duration, and
 * formula-estimated possessions against paired box-score estimates. The possession comparison
 * is an arithmetic consistency check, not independent validation of actual possession counts.
 * @param {import('node:sqlite').DatabaseSync} db - Open CBA database.
 * @param {string} season - Catalog season to inspect.
 * @returns {{auditVersion: string, season: string, summary: Record<string, number>, failures: Array<Record<string, string|number>>}}
 */
export function auditCbaPbpDatabase(db, season = '2026') {
	const games = db.prepare(`SELECT g.id,g.home_team_id,g.away_team_id,g.home_score,g.away_score
		FROM games g WHERE g.season_id=?
		AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=g.id) ORDER BY g.id`).all(season);
	const failures = [];
	const differences = [];
	let terminalScoreReconciled = 0;
	let stintScoreReconciled = 0;
	let durationReconciled = 0;
	let possessionCompared = 0;
	let providerClockSpanPeriodCount = 0;
	let providerClockSpanSeconds = 0;

	for (const game of games) {
		const events = db.prepare('SELECT period,clock,home_score,away_score FROM game_play_by_play WHERE game_id=? ORDER BY rowid').all(game.id);
		const stints = db.prepare('SELECT period,duration_seconds,home_pts,away_pts,possessions FROM game_stints WHERE game_id=?').all(game.id);
		const finalEvent = events.at(-1);
		if (finite(finalEvent?.home_score) === finite(game.home_score)
			&& finite(finalEvent?.away_score) === finite(game.away_score)) terminalScoreReconciled++;
		else failures.push({ gameId: String(game.id), reason: 'terminal_score_mismatch' });

		if (total(stints, 'home_pts') === finite(game.home_score)
			&& total(stints, 'away_pts') === finite(game.away_score)) stintScoreReconciled++;
		else failures.push({ gameId: String(game.id), reason: 'stint_score_mismatch' });

		const eventPeriods = new Map();
		for (const event of events) {
			const period = finite(event.period);
			if (period === null) continue;
			if (!eventPeriods.has(period)) eventPeriods.set(period, []);
			eventPeriods.get(period).push(event);
		}
		const stintSecondsByPeriod = new Map();
		for (const stint of stints) {
			const period = finite(stint.period), seconds = finite(stint.duration_seconds);
			if (period === null || seconds === null) continue;
			stintSecondsByPeriod.set(period, (stintSecondsByPeriod.get(period) || 0) + seconds);
		}
		let periodSpansReconciled = 0;
		for (const [period, periodEvents] of eventPeriods) {
			const firstClock = clockSeconds(String(periodEvents[0].clock ?? ''));
			const lastClock = clockSeconds(String(periodEvents.at(-1).clock ?? ''));
			if (firstClock === null || lastClock === null || firstClock < lastClock) {
				failures.push({ gameId: String(game.id), reason: 'invalid_period_clock_span', period });
				continue;
			}
			const expectedSeconds = firstClock - lastClock;
			providerClockSpanPeriodCount++;
			providerClockSpanSeconds += expectedSeconds;
			const actualSeconds = stintSecondsByPeriod.get(period) || 0;
			if (Math.abs(actualSeconds - expectedSeconds) < 0.01) periodSpansReconciled++;
			else failures.push({ gameId: String(game.id), reason: 'period_duration_mismatch', period, expectedSeconds, actualSeconds });
		}
		if (eventPeriods.size > 0 && periodSpansReconciled === eventPeriods.size) durationReconciled++;

		const teams = db.prepare(`SELECT team_id,fga,oreb,tov,fta FROM team_game_stats
			WHERE game_id=? AND team_id IN (?,?)`).all(game.id, game.home_team_id, game.away_team_id);
		const boxTotal = teams.length === 2 ? teams.map(boxPossessions).reduce((sum, value) => sum + (value ?? NaN), 0) : NaN;
		const stintTotal = total(stints, 'possessions');
		if (Number.isFinite(boxTotal) && stintTotal !== null) {
			possessionCompared++;
			differences.push(Math.abs(boxTotal - stintTotal));
		}
	}

	const sorted = [...differences].sort((left, right) => left - right);
	return {
		auditVersion: 'cba-pbp-reconciliation-v1', season,
		summary: {
			gamesWithPbp: games.length,
			terminalScoreReconciled,
			stintScoreReconciled,
			durationReconciled,
			providerClockSpanPeriodCount,
			providerClockSpanSeconds,
			possessionCompared,
			meanAbsolutePossessionDifference: differences.length ? differences.reduce((sum, value) => sum + value, 0) / differences.length : 0,
			medianAbsolutePossessionDifference: sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0,
			maxAbsolutePossessionDifference: Math.max(0, ...differences),
			possessionDifferencesWithin1: differences.filter((value) => value <= 1).length,
			possessionDifferencesWithin2: differences.filter((value) => value <= 2).length,
		},
		failures,
	};
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const repositoryRoot = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(repositoryRoot, 'data/SQL/CBA.sqlite'));
	const season = process.argv[3] || '2026';
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const report = auditCbaPbpDatabase(db, season);
		console.log(JSON.stringify({ database: databasePath, ...report }, null, 2));
		if (report.failures.length) process.exitCode = 1;
	} finally { db.close(); }
}
