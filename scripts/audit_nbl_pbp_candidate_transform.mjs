#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function groups(rows, field) {
	const result = new Map();
	for (const row of rows) result.set(String(row[field]), [...(result.get(String(row[field])) || []), row]);
	return result;
}

function number(value) {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/** Compare isolated transformed NBL PBP with the read-only canonical schedule, box and roster. */
export async function auditNblPbpCandidateTransform(candidatePath, databasePath, season = '2026') {
	const candidate = JSON.parse(await fs.readFile(candidatePath, 'utf8'));
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const games = db.prepare(`SELECT id,home_team_id,away_team_id,home_score,away_score FROM games
			WHERE season_id=? AND game_state='final' ORDER BY id`).all(String(season));
		const playerRows = db.prepare('SELECT game_id,player_id,team_id,min FROM player_game_stats WHERE season=?').all(String(season));
		const teamRows = db.prepare('SELECT game_id,team_id,fga,oreb,tov,fta FROM team_game_stats WHERE season=?').all(String(season));
		const eventsByGame = groups(candidate.events || [], 'game_id');
		const stintsByGame = groups(candidate.stints || [], 'game_id');
		const playersByGame = groups(playerRows, 'game_id');
		const teamsByGame = groups(teamRows, 'game_id');
		const reports = [];
		let eventRows = 0, actorRows = 0, actorRosterMisses = 0;
		let exactFiveRosterSeconds = 0, positiveStintSeconds = 0;
		for (const game of games) {
			const gameId = String(game.id);
			const events = eventsByGame.get(gameId) || [];
			const stints = stintsByGame.get(gameId) || [];
			if (!events.length) continue;
			eventRows += events.length;
			const rosterRowsForGame = playersByGame.get(gameId) || [];
			const rosterByTeam = new Map();
			for (const player of rosterRowsForGame) rosterByTeam.set(String(player.team_id), new Set([
				...(rosterByTeam.get(String(player.team_id)) || []), String(player.player_id),
			]));
			let rosterValidSeconds = 0, durationSeconds = 0;
			for (const stint of stints) {
				const seconds = Math.max(0, number(stint.duration_seconds) || 0);
				if (seconds <= 0) continue;
				positiveStintSeconds += seconds;
				durationSeconds += seconds;
				const home = JSON.parse(stint.home_lineup_hash || '[]').map(String);
				const away = JSON.parse(stint.away_lineup_hash || '[]').map(String);
				const homeRoster = rosterByTeam.get(String(game.home_team_id)) || new Set();
				const awayRoster = rosterByTeam.get(String(game.away_team_id)) || new Set();
				const valid = home.length === 5 && away.length === 5
					&& new Set(home).size === 5 && new Set(away).size === 5
					&& home.every((id) => homeRoster.has(id)) && away.every((id) => awayRoster.has(id));
				if (valid) { exactFiveRosterSeconds += seconds; rosterValidSeconds += seconds; }
			}
			const terminal = events.at(-1);
			const stintHome = stints.reduce((sum, row) => sum + (number(row.home_pts) || 0), 0);
			const stintAway = stints.reduce((sum, row) => sum + (number(row.away_pts) || 0), 0);
			const periods = [...new Set(events.map((event) => Number(event.period)).filter(Number.isFinite))];
			const expectedSeconds = periods.reduce((sum, period) => sum + (period <= 4 ? 600 : 300), 0);
			for (const event of events) {
				if (event.player_id === null || event.player_id === undefined || String(event.player_id).trim() === '') continue;
				const teamRoster = rosterByTeam.get(String(event.team_id));
				if (!teamRoster) continue;
				actorRows++;
				if (!teamRoster.has(String(event.player_id))) actorRosterMisses++;
			}
			const gameTeams = teamsByGame.get(gameId) || [];
			const boxPossessions = gameTeams.reduce((sum, row) => sum + (number(row.fga) || 0)
				+ 0.44 * (number(row.fta) || 0) - (number(row.oreb) || 0) + (number(row.tov) || 0), 0);
			const stintPossessions = stints.reduce((sum, row) => sum + (number(row.possessions) || 0), 0);
			reports.push({ gameId,
				scoreMatches: Number(terminal?.home_score) === Number(game.home_score) && Number(terminal?.away_score) === Number(game.away_score),
				stintScoreMatches: stintHome === Number(game.home_score) && stintAway === Number(game.away_score),
				durationMatches: Math.abs(durationSeconds - expectedSeconds) < 0.01,
				expectedSeconds, durationSeconds, rosterValidatedFiveOnFiveSeconds: rosterValidSeconds,
				lineupCoveragePct: durationSeconds ? Number((100 * rosterValidSeconds / durationSeconds).toFixed(3)) : null,
				boxPossessions, stintPossessions, possessionDifference: Number((stintPossessions - boxPossessions).toFixed(2)),
			});
		}
		const possessionResiduals = reports.map((row) => row.possessionDifference);
		const absoluteResiduals = possessionResiduals.map(Math.abs).sort((a, b) => a - b);
		const archives = candidate.archives || [];
		const archiveByGame = new Map(archives.map((row) => [String(row.game_id), row]));
		const gamesWithoutPbp = games.filter((game) => !eventsByGame.has(String(game.id))).map((game) => ({
			gameId: String(game.id), source: archiveByGame.get(String(game.id))?.source || 'no-archive-row',
		}));
		return {
			auditVersion: 'nbl-pbp-candidate-transform-v1', season: String(season),
			summary: {
				finalGames: games.length, gamesWithPbp: reports.length, gamesWithoutPbp,
				eventRows, scoreMatches: reports.filter((row) => row.scoreMatches).length,
				stintScoreMatches: reports.filter((row) => row.stintScoreMatches).length,
				durationMatches: reports.filter((row) => row.durationMatches).length,
				actorRows, actorRosterMisses, positiveStintSeconds,
				rosterValidatedFiveOnFiveSeconds: exactFiveRosterSeconds,
				rosterValidatedExposurePct: positiveStintSeconds ? Number((100 * exactFiveRosterSeconds / positiveStintSeconds).toFixed(3)) : null,
				meanAbsolutePossessionDifference: absoluteResiduals.length
					? Number((absoluteResiduals.reduce((sum, value) => sum + value, 0) / absoluteResiduals.length).toFixed(3)) : null,
				meanSignedPossessionDifference: possessionResiduals.length
					? Number((possessionResiduals.reduce((sum, value) => sum + value, 0) / possessionResiduals.length).toFixed(3)) : null,
				possessionDifferencesWithin1: absoluteResiduals.filter((value) => value <= 1).length,
				possessionDifferencesWithin2: absoluteResiduals.filter((value) => value <= 2).length,
				maxAbsolutePossessionDifference: absoluteResiduals.at(-1) ?? null,
			},
			failures: reports.filter((row) => !row.scoreMatches || !row.stintScoreMatches || !row.durationMatches || row.lineupCoveragePct < 100),
			games: reports,
		};
	} finally { db.close(); }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
	const candidatePath = path.resolve(process.argv[2] || '/tmp/nbl-pbp-component-audit-v2/nbl/pbp/all/2026/transformed.json');
	const databasePath = path.resolve(process.argv[3] || 'data/SQL/NBL.sqlite');
	const season = process.argv[4] || '2026';
	console.log(JSON.stringify(await auditNblPbpCandidateTransform(candidatePath, databasePath, season), null, 2));
}
