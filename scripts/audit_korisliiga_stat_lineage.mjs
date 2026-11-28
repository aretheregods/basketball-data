#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const [year = '2026', rawRoot = `data/raw/europe/${year}`, transformedFile = `data/transformed/europe/${year}/transformed.json`, scheduleFile = `data/raw/europe/schedule_korisliiga_${year}.json`] = process.argv.slice(2);
const playerFields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'plus_minus'];
const teamFields = ['fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf'];
const missingSource = {};
const missingBecameValue = {};
const playerValueMismatches = {};
const teamValueMismatches = {};
const transformed = JSON.parse(fs.readFileSync(transformedFile, 'utf8'));
const schedule = JSON.parse(fs.readFileSync(scheduleFile, 'utf8'));
const scheduleGames = new Map((schedule.games || []).map(game => [String(game.game_public_id), game]));
const registry = new Map((schedule.teams || []).map(team => [String(team.public_id), team]));
const teamRows = new Map(transformed.teams.filter(row => row.league === 'korisliiga')
	.map(row => [`${row.game_id}:${row.team_id}`, row]));
const playersByGameTeamAndName = new Map(transformed.players.filter(row => row.league === 'korisliiga' && row.player_name !== 'Team/Bench')
	.map(row => [`${row.game_id}:${row.team_id}:${row.player_name}`, row]));
const scoringRowsByGameTeam = new Map();
for (const row of transformed.players.filter(row => row.league === 'korisliiga')) {
	const key = `${row.game_id}:${row.team_id}`;
	const rows = scoringRowsByGameTeam.get(key) || [];
	rows.push(row);
	scoringRowsByGameTeam.set(key, rows);
}
const gamesById = new Map((transformed.europe_games || []).map(game => [game.id, game]));
let rawGames = 0;
let officialScheduleGames = 0;
let scheduleMatchedGames = 0;
let providerOrderFlips = 0;
let teamRowsChecked = 0;
let matchedPlayers = 0;
let unmatchedPlayers = 0;
let missingTeamRows = 0;
let scheduleSideMismatches = 0;
let scheduleScoreMismatches = 0;
let playerPointScoreMismatches = 0;

function sourceNumber(value) {
	if (value === null || value === undefined || value === '') return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function canonicalTeamId(team) {
	return String(team?.name_en || team?.name_fi || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
		.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function normalizedName(value) {
	return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function teamAliases(fixture, registryTeam, side) {
	const fixtureNames = side === 'a'
		? [fixture?.team_a_name_en, fixture?.team_a_name_fi]
		: [fixture?.team_b_name_en, fixture?.team_b_name_fi];
	return new Set([registryTeam?.name_en, registryTeam?.name_fi, ...fixtureNames]
		.map(normalizedName).filter(Boolean));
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
	if (String(game.competitionId || '').toLowerCase() !== 'korisliiga') continue;
	rawGames++;
	const publicId = String(game.gameId || '').split('_').at(-1) || '';
	const fixture = scheduleGames.get(publicId);
	if (fixture) scheduleMatchedGames++;
	const teamA = registry.get(String(fixture?.team_a_public_id || ''));
	const teamB = registry.get(String(fixture?.team_b_public_id || ''));
	const teamAId = canonicalTeamId(teamA);
	const teamBId = canonicalTeamId(teamB);
	const aliasesA = teamAliases(fixture, teamA, 'a');
	const aliasesB = teamAliases(fixture, teamB, 'b');
	const sourceTeamIds = new Map();
	for (const sourceTeam of [game.homeTeam, game.awayTeam]) {
		const name = normalizedName(sourceTeam?.teamName);
		const matchesA = aliasesA.has(name);
		const matchesB = aliasesB.has(name);
		if (matchesA === matchesB) {
			scheduleSideMismatches++;
			continue;
		}
		sourceTeamIds.set(sourceTeam, matchesA ? teamAId : teamBId);
	}
	if (sourceTeamIds.get(game.homeTeam) === teamBId) providerOrderFlips++;
	const normalizedGame = gamesById.get(game.gameId);
	const scheduleHomeScore = sourceNumber(fixture?.score_a);
	const scheduleAwayScore = sourceNumber(fixture?.score_b);
	const sourceTeamA = [game.homeTeam, game.awayTeam].find(team => sourceTeamIds.get(team) === teamAId);
	const sourceTeamB = [game.homeTeam, game.awayTeam].find(team => sourceTeamIds.get(team) === teamBId);
	if (fixture && scheduleHomeScore !== null && scheduleAwayScore !== null &&
		(sourceNumber(sourceTeamA?.score) !== scheduleHomeScore || sourceNumber(sourceTeamB?.score) !== scheduleAwayScore ||
		 sourceNumber(normalizedGame?.home_score) !== scheduleHomeScore || sourceNumber(normalizedGame?.away_score) !== scheduleAwayScore)) {
		scheduleScoreMismatches++;
	}
	if (fixture?.status === 'CONFIRMED' && scheduleHomeScore !== null && scheduleAwayScore !== null) officialScheduleGames++;

	for (const side of ['homeTeam', 'awayTeam']) {
		const sourceTeam = game[side];
		const expectedTeamId = sourceTeamIds.get(sourceTeam);
		if (!sourceTeam || !expectedTeamId) continue;
		const team = teamRows.get(`${game.gameId}:${expectedTeamId}`);
		if (!team) {
			missingTeamRows++;
			continue;
		}
		teamRowsChecked++;
		const sourcePlayers = sourceTeam.players || [];
		for (const sourcePlayer of sourcePlayers) {
			const normalized = playersByGameTeamAndName.get(`${game.gameId}:${expectedTeamId}:${sourcePlayer.playerName}`);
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
			const explicit = sourceNumber(sourceTeam.statistics?.[field]);
			const values = sourcePlayers.map(player => sourceNumber(player.statistics?.[field]));
			const reconstructed = values.length && values.every(value => value !== null)
				? values.reduce((sum, value) => sum + value, 0)
				: null;
			compare(teamValueMismatches, field, explicit ?? reconstructed, sourceNumber(team[field]));
		}
		const sourceScore = sourceNumber(sourceTeam.score);
		const playerPoints = sourcePlayers.map(player => sourceNumber(player.statistics?.pts));
		const playerPointSum = playerPoints.length && playerPoints.every(value => value !== null)
			? playerPoints.reduce((sum, value) => sum + value, 0)
			: null;
		const normalizedPoints = (scoringRowsByGameTeam.get(`${game.gameId}:${expectedTeamId}`) || []).map(row => sourceNumber(row.pts));
		const normalizedPointSum = normalizedPoints.length && normalizedPoints.every(value => value !== null)
			? normalizedPoints.reduce((sum, value) => sum + value, 0)
			: null;
		if (sourceScore !== null && (sourceNumber(team.pts) !== sourceScore ||
			(playerPointSum !== null && playerPointSum !== sourceScore) ||
			(normalizedPointSum !== null && normalizedPointSum !== sourceScore))) playerPointScoreMismatches++;
	}
}

const report = {
	year, rawGames, officialScheduleGames, scheduleMatchedGames, providerOrderFlips, teamRowsChecked,
	matchedPlayers, unmatchedPlayers, missingTeamRows, scheduleSideMismatches, scheduleScoreMismatches,
	missingSource, missingBecameValue, playerValueMismatches, teamValueMismatches, playerPointScoreMismatches,
};
console.log(JSON.stringify(report, null, 2));
if (unmatchedPlayers || missingTeamRows || scheduleSideMismatches || scheduleScoreMismatches ||
	Object.keys(missingBecameValue).length || Object.keys(playerValueMismatches).length ||
	Object.keys(teamValueMismatches).length || playerPointScoreMismatches) process.exitCode = 1;
