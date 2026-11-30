#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const NBL_FOREIGN_GAMES = Object.freeze({
	2021: {
		'O2021_846603': [['BBC Monthey-Chablais', 81], ['Pully Lausanne Foxes', 95]],
		'O2021_846604': [['BBC Nyon', 81], ['Starwings Basket', 84]],
		'O2021_846605': [['Lugano Tigers', 86], ['Spinelli Massagno', 107]],
		'O2021_846606': [['Union Neuchatel Basket', 65], ['Fribourg Olympic', 84]],
	},
	2022: {
		'O2022_846603': [['BBC Monthey-Chablais', 81], ['Pully Lausanne Foxes', 95]],
		'O2022_846604': [['BBC Nyon', 81], ['Starwings Basket', 84]],
		'O2022_846605': [['Lugano Tigers', 86], ['Spinelli Massagno', 107]],
		'O2022_846606': [['Union Neuchatel Basket', 65], ['Fribourg Olympic', 84]],
	},
});

const EUROPE_MOCK_GAMES = Object.freeze({
	EUROLEAGUE: { prefix: 'E', competition: 'euroleague' }, EUROCUP: { prefix: 'U', competition: 'eurocup' },
});

function rows(db, query, ...values) {
	return db.prepare(query).all(...values);
}

function assertForeignNblFixtures(db) {
	const gameIds = Object.values(NBL_FOREIGN_GAMES).flatMap((games) => Object.keys(games));
	const teams = rows(db, `SELECT game_id, team_name, pts, league FROM team_game_stats WHERE game_id IN (${gameIds.map(() => '?').join(',')}) ORDER BY game_id, team_name`, ...gameIds);
	if (teams.length !== 16 || teams.some((row) => row.league !== 'nbl')) throw new Error(`Expected 16 NBL-labeled foreign team rows; found ${teams.length}`);
	for (const [season, games] of Object.entries(NBL_FOREIGN_GAMES)) {
		for (const [gameId, expected] of Object.entries(games)) {
			const actual = teams.filter((row) => row.game_id === gameId).map((row) => [row.team_name, Number(row.pts)]);
			if (JSON.stringify(actual) !== JSON.stringify([...expected].sort(([a], [b]) => a.localeCompare(b)))) {
				throw new Error(`Unexpected team rows for contaminated fixture ${gameId}`);
			}
			if (gameId.slice(1, 5) !== season) throw new Error(`Fixture season prefix mismatch for ${gameId}`);
		}
	}
	const playerRows = rows(db, `SELECT game_id, season FROM player_game_stats WHERE game_id IN (${gameIds.map(() => '?').join(',')})`, ...gameIds);
	if (playerRows.length !== 170 || playerRows.some((row) => !gameIds.includes(row.game_id))) throw new Error(`Unexpected player rows for NBL foreign fixtures: ${playerRows.length}`);
	if (rows(db, `SELECT 1 FROM games WHERE id IN (${gameIds.map(() => '?').join(',')})`, ...gameIds).length !== 0) {
		throw new Error('Unexpected catalog game records exist for NBL foreign fixtures');
	}
	for (const table of ['game_play_by_play', 'game_stints']) {
		if (rows(db, `SELECT 1 FROM ${table} WHERE game_id IN (${gameIds.map(() => '?').join(',')})`, ...gameIds).length !== 0) {
			throw new Error(`Unexpected ${table} records exist for NBL foreign fixtures`);
		}
	}
	return { gameIds, teamRows: teams.length, playerRows: playerRows.length };
}

function assertEuropeanMockSeason(db, prefix, competition) {
	const gameIds = [1, 2, 3].map((number) => `${prefix}2024_${number}`);
	const gameRows = rows(db, `SELECT id,season_id,competition_id,home_team_id,away_team_id,home_score,away_score,game_state FROM games WHERE id IN (?,?,?) ORDER BY id`, ...gameIds);
	if (gameRows.length !== 3 || gameRows.some((row) => row.season_id !== '2024' || row.competition_id !== competition
		|| row.home_team_id !== 'real-madrid' || row.away_team_id !== 'panathinaikos'
		|| Number(row.home_score) !== 85 || Number(row.away_score) !== 80 || row.game_state !== 'scheduled')) {
		throw new Error(`Unexpected ${competition} 2024 mock game catalog rows`);
	}
	const teamRows = rows(db, `SELECT game_id,team_id,team_name,pts FROM team_game_stats WHERE game_id IN (?,?,?) ORDER BY game_id,team_id`, ...gameIds);
	if (teamRows.length !== 6 || teamRows.some((row) => !(
		(row.team_id === 'real-madrid' && row.team_name === 'REAL MADRID' && Number(row.pts) === 85)
		|| (row.team_id === 'panathinaikos' && row.team_name === 'PANATHINAIKOS BC' && Number(row.pts) === 80)))) {
		throw new Error(`Unexpected ${competition} 2024 mock team stats`);
	}
	const playerRows = rows(db, `SELECT game_id,player_id,player_name,pts FROM player_game_stats WHERE game_id IN (?,?,?) ORDER BY game_id,player_name`, ...gameIds);
	if (playerRows.length !== 12 || playerRows.some((row) => !(
		(row.player_id === 1 && row.player_name === 'Facundo Campazzo' && Number(row.pts) === 15)
		|| (row.player_id === 2 && row.player_name === 'Kostas Sloukas' && Number(row.pts) === 12)
		|| (row.player_name === 'Team/Bench' && [68, 70].includes(Number(row.pts)))))) {
		throw new Error(`Unexpected ${competition} 2024 mock player stats`);
	}
	for (const table of ['game_play_by_play', 'game_stints']) {
		if (rows(db, `SELECT 1 FROM ${table} WHERE game_id IN (?,?,?)`, ...gameIds).length !== 0) {
			throw new Error(`Unexpected ${table} rows for ${competition} mock games`);
		}
	}
	return { gameIds, gameRows: gameRows.length, teamRows: teamRows.length, playerRows: playerRows.length };
}

function deleteFixtureRows(db, table, column, gameIds) {
	return db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${gameIds.map(() => '?').join(',')})`).run(...gameIds).changes;
}

function pruneNbl(databasePath) {
	const db = new DatabaseSync(databasePath);
	try {
		const before = assertForeignNblFixtures(db);
		const backupPath = path.join(os.tmpdir(), `NBL-before-foreign-fixture-prune-${Date.now()}.sqlite`);
		fs.copyFileSync(databasePath, backupPath);
		db.exec('BEGIN IMMEDIATE');
		try {
			const playerRowsRemoved = deleteFixtureRows(db, 'player_game_stats', 'game_id', before.gameIds);
			const teamRowsRemoved = deleteFixtureRows(db, 'team_game_stats', 'game_id', before.gameIds);
			db.exec('COMMIT');
			return { database: databasePath, backupPath, removedGameIds: before.gameIds, playerRowsRemoved, teamRowsRemoved };
		} catch (error) { db.exec('ROLLBACK'); throw error; }
	} finally { db.close(); }
}

function pruneEuropeanLeague(databasePath, prefix, competition) {
	const db = new DatabaseSync(databasePath);
	try {
		const before = assertEuropeanMockSeason(db, prefix, competition);
		const backupPath = path.join(os.tmpdir(), `${path.basename(databasePath, '.sqlite')}-before-mock-season-prune-${Date.now()}.sqlite`);
		fs.copyFileSync(databasePath, backupPath);
		db.exec('BEGIN IMMEDIATE');
		try {
			const playerRowsRemoved = deleteFixtureRows(db, 'player_game_stats', 'game_id', before.gameIds);
			const teamRowsRemoved = deleteFixtureRows(db, 'team_game_stats', 'game_id', before.gameIds);
			const gamesRemoved = deleteFixtureRows(db, 'games', 'id', before.gameIds);
			const orphanPlayersRemoved = db.prepare(`DELETE FROM players WHERE id IN ('1','2') AND NOT EXISTS (SELECT 1 FROM player_game_stats s WHERE s.player_id = players.id)`).run().changes;
			db.exec('COMMIT');
			return { database: databasePath, backupPath, removedGameIds: before.gameIds, gamesRemoved,
				teamRowsRemoved, playerRowsRemoved, orphanPlayersRemoved };
		} catch (error) { db.exec('ROLLBACK'); throw error; }
	} finally { db.close(); }
}

function inspectKnownTestContamination(databaseDirectory) {
	const nblPath = path.join(databaseDirectory, 'NBL.sqlite');
	const nblDb = new DatabaseSync(nblPath, { readOnly: true });
	let nbl;
	try { nbl = assertForeignNblFixtures(nblDb); } finally { nblDb.close(); }
	const europe = Object.entries(EUROPE_MOCK_GAMES).map(([file, config]) => {
		const databasePath = path.join(databaseDirectory, `${file}.sqlite`);
		const db = new DatabaseSync(databasePath, { readOnly: true });
		try { return { databasePath, ...assertEuropeanMockSeason(db, config.prefix, config.competition), ...config }; }
		finally { db.close(); }
	});
	return { nblPath, nbl, europe };
}

/** Inspect and optionally remove only the verified foreign/mock rows. */
export function pruneKnownTestContamination(databaseDirectory, { apply = false } = {}) {
	const preflight = inspectKnownTestContamination(databaseDirectory);
	if (!apply) return { mode: 'dry-run', preflight };
	const nbl = pruneNbl(preflight.nblPath);
	const europe = preflight.europe.map((entry) => pruneEuropeanLeague(
		entry.databasePath, entry.prefix, entry.competition));
	return { mode: 'applied', nbl, europe };
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const databaseDirectory = path.resolve(process.argv[2] || path.join(import.meta.dirname, '..', 'data/SQL'));
	const apply = process.argv.includes('--apply');
	console.log(JSON.stringify(pruneKnownTestContamination(databaseDirectory, { apply }), null, 2));
}
