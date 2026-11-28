#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const year = process.argv[2] || '2026';
const rawDir = process.argv[3] || `data/raw/cba/${year}`;
const payloadDir = process.argv[4] || path.join(rawDir, 'payloads');
const transformedFile = process.argv[5] || `data/transformed/cba/${year}/transformed.json`;
const scheduleDir = process.argv[6] || `data/raw/cba/schedule/${year}`;
const fields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'plus_minus'];
const teamFields = fields.filter((field) => field !== 'plus_minus');
const directFields = Object.fromEntries([
	['pts', 'points'], ['fgm', 'fieldGoals'], ['fga', 'fieldGoalsAttempted'], ['fg3m', 'threePointGoals'],
	['fg3a', 'threePointAttempted'], ['ftm', 'freeThrows'], ['fta', 'freeThrowsAttempted'],
	['oreb', 'reboundsOffensive'], ['dreb', 'reboundsDefensive'], ['reb', 'rebounds'], ['ast', 'assists'],
	['stl', 'steals'], ['blk', 'blocked'], ['tov', 'turnovers'], ['pf', 'fouls'], ['plus_minus', 'plusMinus'],
]);
const normalized = JSON.parse(fs.readFileSync(transformedFile, 'utf8'));
const games = new Map(normalized.games.map((game) => [game.id, game]));
const teams = new Map(normalized.teams.map((row) => [`${row.game_id}:${row.team_id}`, row]));
const players = new Map(normalized.players.map((row) => [`${row.game_id}:${row.player_id}`, row]));
const scheduleFiles = fs.readdirSync(scheduleDir).filter((name) => name.startsWith('official_') && name.endsWith('.json')).sort().reverse();
const scheduleById = new Map();
for (const file of scheduleFiles) {
	const snapshot = JSON.parse(fs.readFileSync(path.join(scheduleDir, file), 'utf8'));
	for (const game of snapshot.games ?? []) {
		const id = String(game.scheduleId ?? '').trim();
		if (id && !scheduleById.has(id)) scheduleById.set(id, game);
	}
}

const report = {
	year, rawGames: 0, finalGames: 0, scheduleMatchedGames: 0, scheduleScoreMismatches: 0,
	missingGameRows: 0, missingTeamRows: 0, missingPlayers: 0,
	playerValueMismatches: {}, missingSource: {}, missingBecameValue: {},
	teamValueMismatches: {}, teamSummaryMismatches: {}, teamOnlyResiduals: {}, teamPlayerResidualMismatches: {},
	playerPointScoreMismatches: 0, scheduleSnapshotFiles: scheduleFiles.length,
};
const add = (record, key, amount = 1) => { record[key] = (record[key] ?? 0) + amount; };
const numeric = (value) => value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
const compare = (expected, actual, mismatchRecord, missingRecord, name) => {
	for (const field of fields) {
		const source = numeric(expected?.[directFields[field]]);
		const observed = numeric(actual?.[field]);
		if (source === null) {
			add(missingRecord, `${name}.${field}`);
			if (observed !== null) add(report.missingBecameValue, `${name}.${field}`);
		} else if (observed === null || Math.abs(source - observed) > 1e-8) add(mismatchRecord, field);
	}
};

for (const file of fs.readdirSync(payloadDir).filter((name) => name.endsWith('.json')).sort()) {
	const scheduleId = path.basename(file, '.json');
	const gameId = `CBA${year}_${scheduleId}`;
	const rawPath = path.join(rawDir, `${gameId}.json`);
	if (!fs.existsSync(rawPath)) continue;
	const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
	const payload = JSON.parse(fs.readFileSync(path.join(payloadDir, file), 'utf8'));
	const schedule = scheduleById.get(scheduleId);
	const transformedGame = games.get(gameId);
	report.rawGames++;
	if (schedule?.isFinal) {
		report.finalGames++;
		if (numeric(schedule.homeScore) === numeric(raw.homeTeam?.score) && numeric(schedule.visitingScore) === numeric(raw.awayTeam?.score)) report.scheduleMatchedGames++;
		else report.scheduleScoreMismatches++;
	}
	if (!transformedGame) report.missingGameRows++;
	const pointSums = [];
	for (const [side, payloadKey, rawTeamKey, teamIdKey] of [
		['home', 'homeCounts', 'homeTeam', 'home_team_id'], ['away', 'visitingCounts', 'awayTeam', 'away_team_id'],
	]) {
		const rawTeam = raw[rawTeamKey];
		if (!rawTeam) continue;
		const teamRow = teams.get(`${gameId}:${transformedGame?.[teamIdKey]}`);
		if (!teamRow) report.missingTeamRows++;
		const sourceRows = (payload[payloadKey] ?? []).filter((row) => row?.playerId !== null && row?.playerId !== undefined && String(row.playerId).trim() !== '');
		const summary = (payload[payloadKey] ?? []).find((row) => row?.playerId === null || row?.playerId === undefined) ?? {};
		const points = sourceRows.map((row) => numeric(row.points));
		pointSums.push(points.length && points.every((value) => value !== null) ? points.reduce((sum, value) => sum + value, 0) : null);
		for (const row of sourceRows) {
			const player = players.get(`${gameId}:${row.playerId}`);
			if (!player) { report.missingPlayers++; continue; }
			compare(row, player, report.playerValueMismatches, report.missingSource, 'player');
		}
		for (const field of teamFields) {
			const sourceField = directFields[field];
			const individual = sourceRows.map((row) => numeric(row[sourceField]));
			const playerTotal = individual.length && individual.every((value) => value !== null) ? individual.reduce((sum, value) => sum + value, 0) : null;
			const residual = ['oreb', 'dreb', 'tov'].includes(field) ? numeric(summary[sourceField]) : 0;
			const sourceTeamTotal = ['oreb', 'dreb', 'reb', 'tov'].includes(field) && playerTotal !== null
				? playerTotal + (field === 'reb' ? (numeric(summary.reboundsOffensive) ?? 0) + (numeric(summary.reboundsDefensive) ?? 0) : residual)
				: playerTotal;
			const expected = playerTotal === null || residual === null ? null : sourceTeamTotal;
			const observed = numeric(teamRow?.[field]);
			if (expected === null) {
				add(report.missingSource, `team.${field}`);
				if (observed !== null) add(report.missingBecameValue, `team.${field}`);
			} else if (observed === null || Math.abs(expected - observed) > 1e-8) add(report.teamValueMismatches, field);
			if (['oreb', 'dreb', 'reb', 'tov'].includes(field) && playerTotal !== null && observed !== null) {
				const observedResidual = observed - playerTotal;
				const expectedResidual = field === 'reb'
					? (numeric(summary.reboundsOffensive) ?? 0) + (numeric(summary.reboundsDefensive) ?? 0)
					: residual;
				if (expectedResidual !== null && Math.abs(observedResidual - expectedResidual) > 1e-8) add(report.teamPlayerResidualMismatches, field);
				if (expectedResidual !== null && expectedResidual > 0) {
					const entry = report.teamOnlyResiduals[field] ?? { rows: 0, total: 0, max: 0 };
					entry.rows++;
					entry.total += expectedResidual;
					entry.max = Math.max(entry.max, expectedResidual);
					report.teamOnlyResiduals[field] = entry;
				}
			}
		}
		const summaryOnlyFields = ['reboundsOffensive', 'reboundsDefensive', 'rebounds', 'turnovers'];
		for (const sourceField of summaryOnlyFields) {
			const value = numeric(summary[sourceField]);
			if (value === null) continue;
			const field = Object.entries(directFields).find(([, mapped]) => mapped === sourceField)?.[0];
			if (!field) continue;
			const playerTotal = sourceRows.map((row) => numeric(row[sourceField]));
			if (!playerTotal.length || playerTotal.some((n) => n === null)) continue;
			const expected = playerTotal.reduce((sum, n) => sum + n, 0) + value;
			if (numeric(teamRow?.[field]) !== expected) add(report.teamSummaryMismatches, field);
		}
	}
	if (pointSums.some((sum) => sum === null) || pointSums[0] !== numeric(raw.homeTeam?.score) || pointSums[1] !== numeric(raw.awayTeam?.score)) report.playerPointScoreMismatches++;
}

console.log(JSON.stringify(report, null, 2));
if (report.scheduleScoreMismatches || report.missingGameRows || report.missingTeamRows || report.missingPlayers ||
	Object.keys(report.playerValueMismatches).length || Object.keys(report.missingBecameValue).length ||
	Object.keys(report.teamValueMismatches).length || Object.keys(report.teamSummaryMismatches).length ||
	Object.keys(report.teamPlayerResidualMismatches).length || report.playerPointScoreMismatches) process.exitCode = 1;
