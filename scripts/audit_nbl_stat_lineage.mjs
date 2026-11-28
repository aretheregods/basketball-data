#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const [year = '2026', rawRoot = `data/raw/nbl/${year}`, transformedFile = `data/transformed/nbl/${year}/transformed.json`] = process.argv.slice(2);
const fields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'plus_minus'];
const missingSource = {};
const missingBecameValue = {};
const playerValueMismatches = {};
const teamTotalMismatches = {};
let playerPointScoreMismatches = 0;
const transformed = JSON.parse(fs.readFileSync(transformedFile, 'utf8'));
const includedGameIds = new Set(transformed.teams.map((row) => String(row.game_id)));
const teamRows = new Map(transformed.teams.map((row) => [`${row.game_id}:${row.team_name}`, row]));
const playerRows = new Map(transformed.players.map((row) => [`${row.game_id}:${row.player_id}`, row]));
let rawGames = 0;
let catalogedGames = 0;
let excludedRawGames = 0;
let matchedPlayers = 0;
let teamRowsChecked = 0;

function sourceValue(stats, field) {
	const raw = stats?.[field];
	const value = raw === null || raw === undefined || raw === ''
		? (field === 'fg3a' ? stats?.threePointersAttempted : undefined)
		: raw;
	if (value === null || value === undefined || value === '') return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function increment(record, field) {
	record[field] = (record[field] ?? 0) + 1;
}

for (const file of fs.readdirSync(rawRoot).filter((name) => name.endsWith('.json')).sort()) {
	const game = JSON.parse(fs.readFileSync(path.join(rawRoot, file), 'utf8'));
	rawGames++;
	if (!includedGameIds.has(String(game.gameId))) {
		excludedRawGames++;
		continue;
	}
	catalogedGames++;
	for (const side of ['homeTeam', 'awayTeam']) {
		const sourceTeam = game[side];
		if (!sourceTeam) continue;
		const team = teamRows.get(`${game.gameId}:${sourceTeam.teamName}`);
		if (!team) continue;
		teamRowsChecked++;
		const players = sourceTeam.players ?? [];
		const playerPoints = players.map((player) => sourceValue(player.statistics, 'pts'));
		const playerPointSum = playerPoints.length && playerPoints.every((value) => value !== null)
			? playerPoints.reduce((sum, value) => sum + value, 0)
			: null;
		if (playerPointSum === null || Number(sourceTeam.score) !== playerPointSum || Number(team.pts) !== playerPointSum) {
			playerPointScoreMismatches++;
		}
		for (const player of players) {
			const row = playerRows.get(`${game.gameId}:${String(player.playerId)}`);
			if (!row) continue;
			matchedPlayers++;
			for (const field of fields) {
				const source = sourceValue(player.statistics, field);
				const actual = row[field] === null || row[field] === undefined ? null : Number(row[field]);
				if (source === null) {
					increment(missingSource, field);
					if (actual !== null) increment(missingBecameValue, field);
				} else if (actual === null || Math.abs(source - actual) > 1e-6) {
					increment(playerValueMismatches, field);
				}
			}
		}
		for (const field of fields.filter((name) => name !== 'pts' && name !== 'plus_minus')) {
			const values = players.map((player) => sourceValue(player.statistics, field));
			const expected = values.length && values.every((value) => value !== null)
				? values.reduce((sum, value) => sum + value, 0)
				: null;
			const actual = team[field] === null || team[field] === undefined ? null : Number(team[field]);
			if (expected === null ? actual !== null : actual === null || Math.abs(expected - actual) > 1e-6) increment(teamTotalMismatches, field);
		}
	}
}

const report = {
	year, rawGames, catalogedGames, excludedRawGames, teamRowsChecked, matchedPlayers,
	missingSource, missingBecameValue, playerValueMismatches, teamTotalMismatches, playerPointScoreMismatches,
};
console.log(JSON.stringify(report, null, 2));
if (Object.keys(missingBecameValue).length || Object.keys(playerValueMismatches).length || Object.keys(teamTotalMismatches).length || playerPointScoreMismatches) {
	process.exitCode = 1;
}
