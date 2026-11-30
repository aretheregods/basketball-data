#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function finite(value) {
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function groupBy(rows, keyOf) {
	const groups = new Map();
	for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) || []), row]);
	return groups;
}

function sum(rows, field) {
	let result = 0;
	for (const row of rows) {
		const value = finite(row[field]);
		if (value === null) return null;
		result += value;
	}
	return rows.length ? result : null;
}

function eventSequence(event) {
	const match = String(event.event_id).match(/_(\d+)$/);
	return match ? Number(match[1]) : null;
}

function boxPossessionEstimate(row) {
	const fga = finite(row.fga), oreb = finite(row.oreb), tov = finite(row.tov), fta = finite(row.fta);
	return fga === null || oreb === null || tov === null || fta === null
		? null : fga - oreb + tov + 0.44 * fta;
}

function emptyComponentCounts() {
	return { fga: 0, fta: 0, oreb: 0, tov: 0 };
}

function countPossessionComponents(events, attributedOnly = false) {
	const counts = emptyComponentCounts();
	for (const event of events) {
		if (attributedOnly && (event.player_id === null || event.player_id === undefined || String(event.player_id).trim() === '')) continue;
		const type = String(event.event_type || '').toLowerCase();
		const subtype = String(event.sub_type || '').toLowerCase();
		if (type.includes('shot') || type === '1' || type === '2' || type.includes('field goal') || type.includes('fg')) counts.fga++;
		if (type.includes('free') || type.includes('ft') || type === '3') counts.fta++;
		if ((type.includes('rebound') || type === '4' || type.includes('rb')) && subtype.includes('off')) counts.oreb++;
		if (type.includes('turnover') || type === '5' || type.includes('tov')) counts.tov++;
	}
	return counts;
}

function estimatedPossessions(counts) {
	return counts.fga + 0.44 * counts.fta - counts.oreb + counts.tov;
}

/**
 * Reconcile normalized NBL PBP events and stints against catalog scores and 40-minute game time.
 * NBL encodes extra period values as 11, 12, ...; each distinct value above 4 is one 5-minute OT.
 * @param {import('node:sqlite').DatabaseSync} db - Open league database.
 * @param {string} season - Catalog season ID.
 * @returns {Record<string, unknown>} Reconciliation report.
 */
export function auditNblPbpDatabase(db, season = '2026') {
	const games = db.prepare(`SELECT id,home_team_id,away_team_id,home_score,away_score FROM games
		WHERE season_id=? AND game_state='final' AND EXISTS (
			SELECT 1 FROM game_play_by_play e WHERE e.game_id=games.id
		) ORDER BY id`).all(season);
	const events = db.prepare(`SELECT event_id,game_id,period,seconds_remaining,home_score,away_score,event_type,sub_type,player_id
		FROM game_play_by_play WHERE game_id IN (
			SELECT id FROM games WHERE season_id=? AND game_state='final'
		)`).all(season);
	const stints = db.prepare(`SELECT game_id,period,duration_seconds,home_pts,away_pts,possessions
		FROM game_stints WHERE game_id IN (
			SELECT id FROM games WHERE season_id=? AND game_state='final'
		)`).all(season);
	const teamRows = db.prepare('SELECT game_id,team_id,fga,oreb,tov,fta FROM team_game_stats WHERE season=?').all(season);
	const eventsByGame = groupBy(events, row => String(row.game_id));
	const stintsByGame = groupBy(stints, row => String(row.game_id));
	const teamsByGame = new Map();
	for (const row of teamRows) teamsByGame.set(`${row.game_id}:${row.team_id}`, row);
	const failures = [];
	const possessionResiduals = [];
	const pbpEventComponentTotals = emptyComponentCounts();
	const attributedPbpEventComponentTotals = emptyComponentCounts();
	const boxComponentTotals = emptyComponentCounts();
	let eventScoreReconciled = 0, stintScoreReconciled = 0, durationReconciled = 0, possessionCompared = 0;

	for (const game of games) {
		const gameId = String(game.id);
		const gameEvents = eventsByGame.get(gameId) || [];
		const gameStints = stintsByGame.get(gameId) || [];
		const pbpComponents = countPossessionComponents(gameEvents);
		const attributedPbpComponents = countPossessionComponents(gameEvents, true);
		for (const component of Object.keys(pbpEventComponentTotals)) {
			pbpEventComponentTotals[component] += pbpComponents[component];
			attributedPbpEventComponentTotals[component] += attributedPbpComponents[component];
		}
		const orderedEvents = [...gameEvents].sort((left, right) => (eventSequence(left) ?? -1) - (eventSequence(right) ?? -1));
		const terminal = orderedEvents.at(-1);
		if (terminal && finite(terminal.home_score) === finite(game.home_score)
			&& finite(terminal.away_score) === finite(game.away_score)) eventScoreReconciled++;
		else failures.push({ gameId, reason: 'event_score_mismatch' });

		if (sum(gameStints, 'home_pts') === finite(game.home_score)
			&& sum(gameStints, 'away_pts') === finite(game.away_score)) stintScoreReconciled++;
		else failures.push({ gameId, reason: 'stint_score_mismatch' });

		const periods = [...new Set(gameEvents.map(row => finite(row.period)).filter(value => value !== null))];
		const expectedSeconds = periods.filter(period => period <= 4).length * 600
			+ periods.filter(period => period > 4).length * 300;
		const actualSeconds = gameStints.reduce((total, row) => total + (finite(row.duration_seconds) || 0), 0);
		if (periods.length > 0 && Math.abs(actualSeconds - expectedSeconds) < 0.01) durationReconciled++;
		else failures.push({ gameId, reason: 'duration_mismatch', expectedSeconds, actualSeconds, periods });

		const home = teamsByGame.get(`${gameId}:${game.home_team_id}`);
		const away = teamsByGame.get(`${gameId}:${game.away_team_id}`);
		if (home && away && gameStints.length > 0) {
			const homeBoxPossessions = boxPossessionEstimate(home);
			const awayBoxPossessions = boxPossessionEstimate(away);
			const stintPossessions = sum(gameStints, 'possessions');
			if (Number.isFinite(homeBoxPossessions) && Number.isFinite(awayBoxPossessions) && stintPossessions !== null) {
				possessionCompared++;
				for (const component of Object.keys(boxComponentTotals)) {
					boxComponentTotals[component] += finite(home[component]) + finite(away[component]);
				}
				const boxPossessions = homeBoxPossessions + awayBoxPossessions;
				possessionResiduals.push({ gameId, homeBoxPossessions, awayBoxPossessions, boxPossessions,
					pbpComponents, attributedPbpComponents,
					boxComponents: Object.fromEntries(Object.keys(boxComponentTotals).map((field) => [field,
						finite(home[field]) + finite(away[field])])),
					stintPossessions, signedDifference: stintPossessions - boxPossessions,
					absoluteDifference: Math.abs(stintPossessions - boxPossessions) });
			}
		}
	}

	const sortedDifferences = possessionResiduals.map((row) => row.absoluteDifference).sort((a, b) => a - b);
	const meanAbsoluteDifference = sortedDifferences.length
		? sortedDifferences.reduce((total, value) => total + value, 0) / sortedDifferences.length : 0;
	const meanSignedDifference = possessionResiduals.length
		? possessionResiduals.reduce((total, row) => total + row.signedDifference, 0) / possessionResiduals.length : 0;
	return {
		auditVersion: 'nbl-pbp-reconciliation-v1', season,
		summary: {
			gamesWithPbp: games.length, eventScoreReconciled, stintScoreReconciled, durationReconciled,
			possessionCompared,
			meanAbsolutePossessionDifference: meanAbsoluteDifference,
			meanSignedPossessionDifference: meanSignedDifference,
			medianAbsolutePossessionDifference: sortedDifferences.length ? sortedDifferences[Math.floor(sortedDifferences.length / 2)] : 0,
			maxAbsolutePossessionDifference: Math.max(0, ...sortedDifferences),
			possessionDifferencesWithin1: sortedDifferences.filter(value => value <= 1).length,
			possessionDifferencesWithin2: sortedDifferences.filter(value => value <= 2).length,
		},
		eventComponentReconciliation: {
			pbpEventComponentTotals,
			attributedPbpEventComponentTotals,
			boxComponentTotals,
			pbpEventPossessionEstimate: estimatedPossessions(pbpEventComponentTotals),
			attributedPbpPossessionEstimate: estimatedPossessions(attributedPbpEventComponentTotals),
			boxPossessionEstimate: estimatedPossessions(boxComponentTotals),
		},
		largestPossessionResiduals: [...possessionResiduals].sort((a, b) => b.absoluteDifference - a.absoluteDifference).slice(0, 10),
		failures,
	};
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const root = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(root, 'data/SQL/NBL.sqlite'));
	const season = process.argv[3] || '2026';
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const report = auditNblPbpDatabase(db, season);
		console.log(JSON.stringify({ database: databasePath, ...report }, null, 2));
		if (report.failures.length) process.exitCode = 1;
	} finally { db.close(); }
}
