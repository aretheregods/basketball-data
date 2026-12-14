import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { clearSeasonStats } from '../src/stages/3-load.mjs';

/**
 * @description Opens a staging database with the two stat tables the loader clears.
 * @param {string} directory - Temporary directory.
 * @returns {DatabaseSync} Open database.
 */
function openDatabase(directory) {
	const db = new DatabaseSync(path.join(directory, 'test.sqlite'));
	db.exec(`
		CREATE TABLE player_game_stats (game_id TEXT, team_id TEXT, player_id TEXT, league TEXT, season TEXT);
		CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, league TEXT, season TEXT);
	`);
	for (const id of ['g1', 'g2', 'g3']) {
		db.prepare('INSERT INTO player_game_stats VALUES (?,?,?,?,?)').run(id, 't1', `p-${id}`, 'cba', '2026');
		db.prepare('INSERT INTO team_game_stats VALUES (?,?,?,?)').run(id, 't1', 'cba', '2026');
	}
	db.prepare('INSERT INTO player_game_stats VALUES (?,?,?,?,?)').run('other', 't9', 'p-other', 'cba', '2025');
	return db;
}

/**
 * @description Counts the rows left in one table.
 * @param {DatabaseSync} db - Open database.
 * @param {string} table - Table name.
 * @returns {number} Row count.
 */
function count(db, table) {
	return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
}

describe('windowed load clears only its own games', () => {
	it('keeps the season when the window fetched nothing', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'load-window-'));
		try {
			const db = openDatabase(directory);
			clearSeasonStats(db, { league: 'cba', season: '2026', gameIds: [] });
			assert.equal(count(db, 'player_game_stats'), 4);
			assert.equal(count(db, 'team_game_stats'), 3);
			db.close();
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('replaces only the games in the window', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'load-window-'));
		try {
			const db = openDatabase(directory);
			clearSeasonStats(db, { league: 'cba', season: '2026', gameIds: ['g2'] });
			const remaining = db.prepare('SELECT game_id FROM player_game_stats ORDER BY game_id').all().map((row) => row.game_id);
			assert.deepEqual(remaining, ['g1', 'g3', 'other']);
			assert.equal(count(db, 'team_game_stats'), 2);
			db.close();
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('still clears the whole season for a backfill with no window', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'load-window-'));
		try {
			const db = openDatabase(directory);
			clearSeasonStats(db, { league: 'cba', season: '2026' });
			const remaining = db.prepare('SELECT game_id FROM player_game_stats ORDER BY game_id').all().map((row) => row.game_id);
			assert.deepEqual(remaining, ['other']);
			assert.equal(count(db, 'team_game_stats'), 0);
			db.close();
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
});
