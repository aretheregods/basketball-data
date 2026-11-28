#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const [year = '2026', rawRoot = `data/raw/nba/${year}`, transformedFile = `data/transformed/nba/${year}/transformed.json`] = process.argv.slice(2);
const fields = {
	points: 'pts', fieldGoalsMade: 'fgm', fieldGoalsAttempted: 'fga',
	threePointersMade: 'fg3m', threePointersAttempted: 'fg3a',
	freeThrowsMade: 'ftm', freeThrowsAttempted: 'fta', reboundsOffensive: 'oreb',
	reboundsDefensive: 'dreb', reboundsTotal: 'reb', assists: 'ast', steals: 'stl',
	blocks: 'blk', turnovers: 'tov', foulsPersonal: 'pf',
	fieldGoalsPercentage: 'fg_pct', threePointersPercentage: 'fg3_pct',
	freeThrowsPercentage: 'ft_pct', plusMinusPoints: 'plus_minus',
};
const sourceMissing = { team: {}, player: {} };
const missingBecameValue = { team: {}, player: {} };
const valueMismatches = { team: {}, player: {} };
const transformed = JSON.parse(fs.readFileSync(transformedFile, 'utf8'));
const teamByKey = new Map(transformed.teams.map((row) => [`${row.game_id}:${row.team_id}`, row]));
const playerByKey = new Map(transformed.players.map((row) => [`${row.game_id}:${row.team_id}:${row.player_id}`, row]));
let finalGames = 0;
let comparedTeams = 0;
let comparedPlayers = 0;

function compare(entity, stats, row) {
	for (const [sourceField, normalizedField] of Object.entries(fields)) {
		const raw = stats?.[sourceField];
		const actual = row[normalizedField];
		if (raw === undefined || raw === null || raw === '') {
			sourceMissing[entity][sourceField] = (sourceMissing[entity][sourceField] ?? 0) + 1;
			if (actual !== null && actual !== undefined) {
				missingBecameValue[entity][sourceField] = (missingBecameValue[entity][sourceField] ?? 0) + 1;
			}
			continue;
		}
		const expected = Number(raw);
		const actualNumber = Number(actual);
		if (Number.isFinite(expected) && (!Number.isFinite(actualNumber) || Math.abs(expected - actualNumber) > 1e-6)) {
			valueMismatches[entity][sourceField] = (valueMismatches[entity][sourceField] ?? 0) + 1;
		}
	}
}

for (const file of fs.readdirSync(rawRoot).filter((name) => name.endsWith('.json')).sort()) {
	const game = JSON.parse(fs.readFileSync(path.join(rawRoot, file), 'utf8'));
	if (Number(game.gameStatus) !== 3) continue;
	finalGames++;
	for (const side of ['homeTeam', 'awayTeam']) {
		const team = game[side];
		if (!team) continue;
		const teamRow = teamByKey.get(`${game.gameId}:${team.teamId}`);
		if (!teamRow) continue;
		compare('team', team.statistics, teamRow);
		comparedTeams++;
		for (const player of team.players ?? []) {
			const playerRow = playerByKey.get(`${game.gameId}:${team.teamId}:${player.personId}`);
			if (!playerRow) continue;
			compare('player', player.statistics, playerRow);
			comparedPlayers++;
		}
	}
}

console.log(JSON.stringify({
	year, finalGames, comparedTeams, comparedPlayers,
	sourceMissing, missingBecameValue, valueMismatches,
}, null, 2));
