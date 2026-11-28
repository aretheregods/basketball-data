#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const [year = '2027', rawRoot = `data/raw/europe/${year}`, transformedFile = `data/transformed/europe/${year}/transformed.json`] = process.argv.slice(2);
const playerFields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'plus_minus'];
const teamFields = ['fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf'];
const missingSource = {};
const missingBecameValue = {};
const playerValueMismatches = {};
const teamValueMismatches = {};
const transformed = JSON.parse(fs.readFileSync(transformedFile, 'utf8'));
const playersByGameTeamAndName = new Map(transformed.players.filter(row => row.league === 'bnxt' && row.player_name !== 'Team/Bench')
	.map(row => [`${row.game_id}:${row.team_id}:${row.player_name}`, row]));
const playersByGameAndTeam = new Map();
for (const row of transformed.players.filter(row => row.league === 'bnxt')) {
	const key = `${row.game_id}:${row.team_id}`;
	const players = playersByGameAndTeam.get(key) || [];
	players.push(row);
	playersByGameAndTeam.set(key, players);
}
const teamsByGameAndName = new Map(transformed.teams.filter(row => row.league === 'bnxt')
	.map(row => [`${row.game_id}:${row.team_name}`, row]));
let rawGames = 0;
let teamRowsChecked = 0;
let matchedPlayers = 0;
let unmatchedPlayers = 0;
let teamScoreMismatches = 0;

function sourceNumber(value) {
	if (value === null || value === undefined || value === '') return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function addCount(record, field) {
	record[field] = (record[field] || 0) + 1;
}

function compare(record, field, expected, actual) {
	if (expected === null) {
		if (actual !== null) addCount(record, field);
	} else if (actual === null || Math.abs(expected - actual) > 1e-6) {
		addCount(record, field);
	}
}

for (const fileName of fs.readdirSync(rawRoot).filter(file => file.endsWith('.json')).sort()) {
	const game = JSON.parse(fs.readFileSync(path.join(rawRoot, fileName), 'utf8'));
	if (String(game.competitionId || '').toLowerCase() !== 'bnxt') continue;
	rawGames++;
	for (const side of ['homeTeam', 'awayTeam']) {
		const sourceTeam = game[side];
		if (!sourceTeam) continue;
		const team = teamsByGameAndName.get(`${game.gameId}:${sourceTeam.teamName}`);
		if (!team) continue;
		teamRowsChecked++;
		const sourcePlayers = sourceTeam.players || [];
		for (const sourcePlayer of sourcePlayers) {
			const key = `${game.gameId}:${team.team_id}:${sourcePlayer.playerName}`;
			const normalized = playersByGameTeamAndName.get(key);
			if (!normalized) {
				unmatchedPlayers++;
				continue;
			}
			matchedPlayers++;
			for (const field of playerFields) {
				const expected = sourceNumber(sourcePlayer.statistics?.[field]);
				const actual = sourceNumber(normalized[field]);
				if (expected === null) {
					addCount(missingSource, field);
					if (actual !== null) addCount(missingBecameValue, field);
				} else compare(playerValueMismatches, field, expected, actual);
			}
		}

		for (const field of teamFields) {
			const sourceValue = sourceNumber(sourceTeam.statistics?.[field]);
			const playerValues = sourcePlayers.map(player => sourceNumber(player.statistics?.[field]));
			const reconstructed = playerValues.length && playerValues.every(value => value !== null)
				? playerValues.reduce((sum, value) => sum + value, 0)
				: null;
			const expected = sourceValue ?? reconstructed;
			compare(teamValueMismatches, field, expected, sourceNumber(team[field]));
		}

		const sourceScore = sourceNumber(sourceTeam.score);
		const normalizedScoringRows = (playersByGameAndTeam.get(`${game.gameId}:${team.team_id}`) || [])
			.map(row => sourceNumber(row.pts));
		const normalizedScore = normalizedScoringRows.length && normalizedScoringRows.every(value => value !== null)
			? normalizedScoringRows.reduce((sum, value) => sum + value, 0)
			: null;
		if (sourceScore !== null && (sourceNumber(team.pts) !== sourceScore || normalizedScore !== sourceScore)) teamScoreMismatches++;
	}
}

const report = {
	year, rawGames, teamRowsChecked, matchedPlayers, unmatchedPlayers,
	missingSource, missingBecameValue, playerValueMismatches, teamValueMismatches, teamScoreMismatches,
};
console.log(JSON.stringify(report, null, 2));
if (unmatchedPlayers || Object.keys(missingBecameValue).length || Object.keys(playerValueMismatches).length ||
	Object.keys(teamValueMismatches).length || teamScoreMismatches) process.exitCode = 1;
