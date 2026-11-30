#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const FIELDS = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf'];
const LEAGUES = Object.freeze({ euroleague: 'EUROLEAGUE.sqlite', eurocup: 'EUROCUP.sqlite' });

function normalizedName(value) {
	return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function numeric(value) {
	if (value === null || value === undefined || value === '') return null;
	const result = Number(value);
	return Number.isFinite(result) ? result : null;
}

function sourceRows(game) {
	return [game.homeTeam, game.awayTeam].flatMap((team) => (team?.players || []).map((player) => ({
		game_id: String(game.gameId), team_abbreviation: String(team.teamId || ''),
		player_name: String(player.playerName || ''), ...player.statistics,
	})));
}

/** Compare normalized provider-shaped box rows with the league SQLite rows using game, team, and player name. */
export function comparePlayerBoxRows(source, database) {
	const key = (row) => `${row.game_id}|${String(row.team_abbreviation || '').trim().toLowerCase()}|${normalizedName(row.player_name)}`;
	const sourceByKey = new Map(source.map((row) => [key(row), row]));
	const databaseByKey = new Map(database.map((row) => [key(row), row]));
	const fields = Object.fromEntries(FIELDS.map((field) => [field, { comparable: 0, equal: 0, different: 0, sourceMissing: 0, databaseMissing: 0 }]));
	const mismatches = [];
	let matchedRows = 0;
	let rowsWithAnyMismatch = 0;
	for (const [rowKey, sourceRow] of sourceByKey) {
		const dbRow = databaseByKey.get(rowKey);
		if (!dbRow) continue;
		matchedRows++;
		let rowHasMismatch = false;
		for (const field of FIELDS) {
			const left = numeric(sourceRow[field]), right = numeric(dbRow[field]);
			if (left === null) { fields[field].sourceMissing++; continue; }
			if (right === null) { fields[field].databaseMissing++; continue; }
			fields[field].comparable++;
			if (left === right) fields[field].equal++;
			else {
				rowHasMismatch = true;
				fields[field].different++;
				if (mismatches.length < 50) mismatches.push({ game_id: sourceRow.game_id, team: sourceRow.team_abbreviation, player: sourceRow.player_name, field, source: left, database: right });
			}
		}
		if (rowHasMismatch) rowsWithAnyMismatch++;
	}
	return { sourceRows: source.length, databaseRows: database.length, matchedRows, rowsWithAnyMismatch,
		sourceOnlyRows: [...sourceByKey.keys()].filter((rowKey) => !databaseByKey.has(rowKey)).length,
		databaseOnlyRows: [...databaseByKey.keys()].filter((rowKey) => !sourceByKey.has(rowKey)).length,
		fields, mismatchExamples: mismatches };
}

export function auditEuropePlayerBox(league, season, rawDirectory, databasePath) {
	if (!LEAGUES[league]) throw new Error(`Unsupported league: ${league}`);
	const files = fs.readdirSync(rawDirectory).filter((file) => file.endsWith('.json'));
	const sourceRowsForSeason = [];
	let sourceGames = 0;
	for (const file of files) {
		const game = JSON.parse(fs.readFileSync(path.join(rawDirectory, file), 'utf8'));
		if (String(game.competitionId).toLowerCase() !== league || String(game.seasonId) !== String(season)) continue;
		sourceGames++;
		sourceRowsForSeason.push(...sourceRows(game));
	}
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const databaseRows = db.prepare('SELECT game_id,team_abbreviation,player_name,pts,fgm,fga,fg3m,fg3a,ftm,fta,oreb,dreb,reb,ast,stl,blk,tov,pf FROM player_game_stats WHERE lower(league)=? AND season=?').all(league, String(season));
		return { auditVersion: 'europe-player-box-reconciliation-v1', league, season: String(season), sourceGames,
			databaseGames: new Set(databaseRows.map((row) => String(row.game_id))).size,
			comparison: comparePlayerBoxRows(sourceRowsForSeason, databaseRows) };
	} finally { db.close(); }
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const root = path.resolve(import.meta.dirname, '..');
	const rawRoot = path.resolve(process.argv[2] || path.join(root, 'data/raw/europe/2026'));
	const databaseRoot = path.resolve(process.argv[3] || path.join(root, 'data/SQL'));
	const season = String(process.argv[4] || '2026');
	const reports = Object.keys(LEAGUES).map((league) => auditEuropePlayerBox(league, season, rawRoot, path.join(databaseRoot, LEAGUES[league])));
	console.log(JSON.stringify({ generatedAt: new Date().toISOString(), rawRoot, reports }, null, 2));
}
