#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const positional = args.filter((arg) => !arg.startsWith('--'));
const year = positional[0] || '2026';
const competition = args.find((arg) => arg.startsWith('--competition='))?.split('=')[1]?.toLowerCase() || 'euroleague';
const rawRoot = positional[1] || `data/raw/europe/${year}`;
const transformedFile = positional[2] || `data/transformed/europe/${year}/transformed.json`;
const scheduleFile = positional[3] || `data/raw/europe/schedule_${competition}_${year}.json`;
const fields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'plus_minus'];
const teamSourceFields = fields.filter((field) => field !== 'plus_minus'); // EL team +/- is derived from final scores, not present in raw team stats.
const countFields = fields.filter((field) => !['pts', 'plus_minus'].includes(field));
// EuroLeague team totals include team rebounds and team turnovers that are not
// attributed to an individual player, so their player-sum difference is logged
// as a residual rather than treated as a lost/mutated player stat.
const teamOnlyResidualFields = new Set(['oreb', 'dreb', 'reb', 'tov']);
const transformed = JSON.parse(fs.readFileSync(transformedFile, 'utf8'));
const schedule = JSON.parse(fs.readFileSync(scheduleFile, 'utf8'));
const teams = new Map(transformed.teams.filter((row) => row.league === competition)
	.map((row) => [`${row.game_id}:${row.team_abbreviation}`, row]));
const players = new Map(transformed.players.filter((row) => row.league === competition)
	.map((row) => [`${row.game_id}:${row.team_abbreviation}:${row.player_name}`, row]));
const scheduleById = new Map((schedule.games ?? []).map((game) => [game.identifier, game]));
const missingSource = {};
const missingBecameValue = {};
const playerValueMismatches = {};
const teamValueMismatches = {};
const teamTotalMismatches = {};
const teamAggregateResiduals = {};
let rawGames = 0;
let finalGames = 0;
let scheduleMatchedGames = 0;
let scheduleScoreMismatches = 0;
let missingTeamRows = 0;
let matchedPlayers = 0;
let unmatchedPlayers = 0;
let playerPointScoreMismatches = 0;

function value(stats, field) {
	const raw = stats?.[field];
	if (raw === null || raw === undefined || raw === '') return null;
	const number = Number(raw);
	return Number.isFinite(number) ? number : null;
}

function increment(record, field) {
	record[field] = (record[field] ?? 0) + 1;
}

function compare(source, actual, mismatchRecord, missingRecord, entity, comparedFields = fields) {
	for (const field of comparedFields) {
		const expected = value(source, field);
		const observed = actual[field] === null || actual[field] === undefined ? null : Number(actual[field]);
		if (expected === null) {
			increment(missingRecord, `${entity}.${field}`);
			if (observed !== null) increment(missingBecameValue, `${entity}.${field}`);
		} else if (observed === null || !Number.isFinite(observed) || Math.abs(expected - observed) > 1e-6) {
			increment(mismatchRecord, `${entity}.${field}`);
		}
	}
}

for (const file of fs.readdirSync(rawRoot).filter((name) => name.endsWith('.json')).sort()) {
	const game = JSON.parse(fs.readFileSync(path.join(rawRoot, file), 'utf8'));
	if (String(game.competitionId).toLowerCase() !== competition) continue;
	rawGames++;
	const scheduled = scheduleById.get(game.gameId);
	if (scheduled?.played) {
		finalGames++;
		if (scheduled.local?.score === game.homeTeam?.score && scheduled.road?.score === game.awayTeam?.score) scheduleMatchedGames++;
		else scheduleScoreMismatches++;
	}
	for (const side of ['homeTeam', 'awayTeam']) {
		const sourceTeam = game[side];
		if (!sourceTeam) continue;
		const team = teams.get(`${game.gameId}:${sourceTeam.teamId}`);
		if (!team) {
			missingTeamRows++;
			continue;
		}
		compare(sourceTeam.statistics, team, teamValueMismatches, missingSource, 'team', teamSourceFields);
		const playerPoints = [];
		for (const player of sourceTeam.players ?? []) {
			const row = players.get(`${game.gameId}:${sourceTeam.teamId}:${player.playerName}`);
			if (!row) {
				unmatchedPlayers++;
				continue;
			}
			matchedPlayers++;
			compare(player.statistics, row, playerValueMismatches, missingSource, 'player');
			playerPoints.push(value(player.statistics, 'pts'));
		}
		const points = playerPoints.length && playerPoints.every((point) => point !== null)
			? playerPoints.reduce((sum, point) => sum + point, 0)
			: null;
		if (points === null || points !== Number(sourceTeam.score)) playerPointScoreMismatches++;
		for (const field of countFields) {
			const values = (sourceTeam.players ?? []).map((player) => value(player.statistics, field));
			const expected = values.length && values.every((item) => item !== null)
				? values.reduce((sum, item) => sum + item, 0)
				: null;
			const observed = team[field] === null || team[field] === undefined ? null : Number(team[field]);
			if (expected === null ? observed !== null : observed === null || Math.abs(expected - observed) > 1e-6) {
				if (teamOnlyResidualFields.has(field) && expected !== null && observed !== null) {
					const residual = Math.abs(expected - observed);
					const record = teamAggregateResiduals[field] ?? { rows: 0, absoluteDifference: 0, maxDifference: 0 };
					record.rows++;
					record.absoluteDifference += residual;
					record.maxDifference = Math.max(record.maxDifference, residual);
					teamAggregateResiduals[field] = record;
				} else {
					increment(teamTotalMismatches, field);
				}
			}
		}
	}
}

const report = {
	year, competition, rawGames, finalGames, scheduleMatchedGames, scheduleScoreMismatches,
	teamRowsChecked: rawGames * 2 - missingTeamRows, missingTeamRows, matchedPlayers, unmatchedPlayers,
	missingSource, missingBecameValue, playerValueMismatches, teamValueMismatches,
	teamTotalMismatches, teamAggregateResiduals, playerPointScoreMismatches,
};
console.log(JSON.stringify(report, null, 2));
if (scheduleScoreMismatches || missingTeamRows || unmatchedPlayers || Object.keys(missingBecameValue).length ||
	Object.keys(playerValueMismatches).length || Object.keys(teamValueMismatches).length ||
	Object.keys(teamTotalMismatches).length || playerPointScoreMismatches) process.exitCode = 1;
