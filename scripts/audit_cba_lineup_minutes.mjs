#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseMinutes } from './audit_player_feature_readiness.mjs';

/**
 * Compares provider box-score minutes with exposure reconstructed only from positive-duration,
 * exact 5v5 stints whose player IDs exist on the same game/team roster. Since non-5v5 windows
 * are excluded, these reconstructed totals are a lower bound, not an imputation.
 * @param {import('node:sqlite').DatabaseSync} db - Open CBA SQLite database.
 * @param {string} season - Catalog season to inspect.
 * @returns {{auditVersion: string, season: string, summary: Record<string, number>}}
 */
export function auditCbaLineupMinutes(db, season = '2026') {
	const games = db.prepare(`SELECT id,home_team_id,away_team_id FROM games WHERE season_id=?
		AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=games.id)`).all(season);
	const players = db.prepare(`SELECT game_id,team_id,player_id,player_name,min FROM player_game_stats
		WHERE season=? AND game_id IN (SELECT id FROM games WHERE season_id=?
		AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=games.id))`).all(season, season);
	const playerByKey = new Map(players.map((row) => [`${row.game_id}:${row.team_id}:${row.player_id}`, row]));
	const reconstructedSeconds = new Map();
	let fiveOnFivePositiveDurationStints = 0;
	let rosterResolvedPositiveDurationStints = 0;
	for (const game of games) {
		const stints = db.prepare(`SELECT home_lineup_hash,away_lineup_hash,duration_seconds FROM game_stints WHERE game_id=?`).all(game.id);
		for (const stint of stints) {
			const duration = Number(stint.duration_seconds);
			if (!Number.isFinite(duration) || duration <= 0) continue;
			let home, away;
			try {
				home = JSON.parse(String(stint.home_lineup_hash));
				away = JSON.parse(String(stint.away_lineup_hash));
			} catch { continue; }
			if (!Array.isArray(home) || !Array.isArray(away) || home.length !== 5 || away.length !== 5
				|| new Set(home.map(String)).size !== 5 || new Set(away.map(String)).size !== 5) continue;
			fiveOnFivePositiveDurationStints++;
			const resolved = [...home.map(String).map((id) => [`${game.id}:${game.home_team_id}:${id}`, id]),
				...away.map(String).map((id) => [`${game.id}:${game.away_team_id}:${id}`, id])];
			if (!resolved.every(([key]) => playerByKey.has(key))) continue;
			rosterResolvedPositiveDurationStints++;
			for (const [key] of resolved) reconstructedSeconds.set(key, (reconstructedSeconds.get(key) || 0) + duration);
		}
	}

	let comparablePlayers = 0;
	let positiveBoxMinutes = 0;
	let meanAbsoluteErrorSeconds = 0;
	let overcovered60Seconds = 0;
	let undercovered60Seconds = 0;
	const absoluteErrors = [];
	const overcoveredExamples = [];
	for (const row of players) {
		const boxMinutes = parseMinutes(row.min);
		if (boxMinutes === null || !row.player_id) continue;
		positiveBoxMinutes++;
		const key = `${row.game_id}:${row.team_id}:${row.player_id}`;
		const difference = (reconstructedSeconds.get(key) || 0) - (boxMinutes * 60);
		absoluteErrors.push(Math.abs(difference));
		if (difference > 60) {
			overcovered60Seconds++;
			overcoveredExamples.push({
				gameId: String(row.game_id), teamId: String(row.team_id), playerId: String(row.player_id),
				playerName: String(row.player_name ?? ''), boxMinutes,
				reconstructedFiveOnFiveMinutes: Number(((reconstructedSeconds.get(key) || 0) / 60).toFixed(2)),
				overcoveredMinutes: Number((difference / 60).toFixed(2)),
			});
		}
		if (difference < -60) undercovered60Seconds++;
	}
	comparablePlayers = absoluteErrors.length;
	meanAbsoluteErrorSeconds = comparablePlayers
		? absoluteErrors.reduce((sum, value) => sum + value, 0) / comparablePlayers : 0;
	return {
		auditVersion: 'cba-lineup-minutes-v1', season,
		summary: {
			games: games.length,
			playerBoxRows: players.length,
			positiveBoxMinutes,
			fiveOnFivePositiveDurationStints,
			rosterResolvedPositiveDurationStints,
			playersWithFiveOnFiveExposure: reconstructedSeconds.size,
			comparablePlayers,
			meanAbsoluteMinutesDifference: meanAbsoluteErrorSeconds / 60,
			overcoveredByMoreThanOneMinute: overcovered60Seconds,
			undercoveredByMoreThanOneMinute: undercovered60Seconds,
			topOvercoveredPlayerGames: overcoveredExamples.sort((a, b) => b.overcoveredMinutes - a.overcoveredMinutes).slice(0, 20),
		},
	};
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const repositoryRoot = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(repositoryRoot, 'data/SQL/CBA.sqlite'));
	const season = process.argv[3] || '2026';
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		console.log(JSON.stringify({ database: databasePath, ...auditCbaLineupMinutes(db, season) }, null, 2));
	} finally { db.close(); }
}
