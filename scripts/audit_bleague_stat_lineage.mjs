#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const [year = '2026', rawRoot = `data/raw/bleague/${year}`, transformedFile = `data/transformed/bleague/${year}/transformed.json`] = process.argv.slice(2);
const fields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'plus_minus'];
const countFields = fields.filter((field) => !['pts', 'plus_minus'].includes(field));
const missingSource = {};
const missingBecameValue = {};
const playerValueMismatches = {};
const teamTotalMismatches = {};
// Expected, not an error: the official team row counts team rebounds and team turnovers that no
// player owns, so `official total - player sum` is normally positive. Counted here so the
// reconciliation is visible rather than silently renamed.
const teamTotalPlayerSumGaps = {};
const transformed = JSON.parse(fs.readFileSync(transformedFile, 'utf8'));
const teamRows = new Map(transformed.teams.map((row) => [`${row.game_id}:${row.team_name}`, row]));
const playerRows = new Map(transformed.players.filter((row) => row.player_name !== 'Team/Bench')
	.map((row) => [`${row.game_id}:${row.player_id}`, row]));
let rawGames = 0;
let teamRowsChecked = 0;
let matchedPlayers = 0;
let unmatchedPlayers = 0;
let playerPointScoreMismatches = 0;

function sourceValue(stats, field) {
	const value = stats?.[field];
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
	for (const side of ['homeTeam', 'awayTeam']) {
		const sourceTeam = game[side];
		if (!sourceTeam) continue;
		const team = teamRows.get(`${game.gameId}:${sourceTeam.teamName}`);
		if (!team) continue;
		teamRowsChecked++;
		const players = sourceTeam.players ?? [];
		const points = players.map((player) => sourceValue(player.statistics, 'pts'));
		const pointSum = points.length && points.every((value) => value !== null)
			? points.reduce((sum, value) => sum + value, 0)
			: null;
		if (pointSum === null || pointSum !== Number(sourceTeam.score) || pointSum !== Number(team.pts)) playerPointScoreMismatches++;

		for (const player of players) {
			const row = playerRows.get(`${game.gameId}:${String(player.playerId)}`);
			if (!row) {
				unmatchedPlayers++;
				continue;
			}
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

		for (const field of countFields) {
			const values = players.map((player) => sourceValue(player.statistics, field));
			const playerSum = values.length && values.every((value) => value !== null)
				? values.reduce((sum, value) => sum + value, 0)
				: null;
			// The transform prefers the provider's official team total; the player sum is only a
			// fallback. Lineage is therefore checked against whichever value was authoritative.
			const providerValue = sourceTeam.providerMetrics?.teamCounts?.[field];
			const provider = typeof providerValue === 'number' ? providerValue : null;
			const expected = provider !== null ? provider : playerSum;
			const actual = team[field] === null || team[field] === undefined ? null : Number(team[field]);
			if (expected === null ? actual !== null : actual === null || Math.abs(expected - actual) > 1e-6) increment(teamTotalMismatches, field);
			if (provider !== null && playerSum !== null && Math.abs(provider - playerSum) > 1e-6) increment(teamTotalPlayerSumGaps, field);
		}
	}
}

const report = {
	year, rawGames, teamRowsChecked, matchedPlayers, unmatchedPlayers,
	missingSource, missingBecameValue, playerValueMismatches, teamTotalMismatches, teamTotalPlayerSumGaps, playerPointScoreMismatches,
};
console.log(JSON.stringify(report, null, 2));
if (unmatchedPlayers || Object.keys(missingBecameValue).length || Object.keys(playerValueMismatches).length ||
	Object.keys(teamTotalMismatches).length || playerPointScoreMismatches) process.exitCode = 1;
