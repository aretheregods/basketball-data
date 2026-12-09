import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findCoverageDrops, readCoverage } from '../src/utils/refreshCoverage.mjs';

test('readCoverage counts the rows a refresh must preserve', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'refresh-coverage-'));
	t.after(() => fs.rm(directory, { recursive: true, force: true }));
	const databasePath = path.join(directory, 'LEAGUE.sqlite');
	const database = new DatabaseSync(databasePath);
	database.exec(`
		CREATE TABLE games (id TEXT, game_state TEXT);
		CREATE TABLE team_game_stats (game_id TEXT, provider_metrics TEXT);
		CREATE TABLE player_game_stats (game_id TEXT);
		CREATE TABLE game_play_by_play (game_id TEXT);
		CREATE TABLE game_stints (game_id TEXT);
		INSERT INTO games VALUES ('g1', 'final'), ('g2', 'scheduled');
		INSERT INTO team_game_stats VALUES ('g1', '{"poss":70}'), ('g1', NULL), ('g2', '{"poss":71}');
		INSERT INTO player_game_stats VALUES ('g1'), ('g1');
		INSERT INTO game_play_by_play VALUES ('g1'), ('g1');
		INSERT INTO game_stints VALUES ('g1');
	`);
	database.close();

	assert.deepEqual(readCoverage(databasePath), {
		games: 2,
		finalGames: 1,
		teamGameStats: 3,
		playerGameStats: 2,
		providerTeamRows: 2,
		pbpGames: 1,
		pbpEvents: 2,
		pbpStints: 1,
	});
	assert.equal(readCoverage(path.join(directory, 'ABSENT.sqlite')), null);
});

test('findCoverageDrops names every decrease and ignores new or unsupported metrics', () => {
	const before = { finals: 10, providerRows: 8, pbpEvents: 100, unsupported: null };
	const after = { finals: 10, providerRows: 7, pbpEvents: 99, unsupported: 0, newMetric: 5 };
	assert.deepEqual(findCoverageDrops(before, after), ['providerRows 8 -> 7', 'pbpEvents 100 -> 99']);
	assert.deepEqual(findCoverageDrops(before, { ...before, finals: 11 }), []);
	assert.deepEqual(findCoverageDrops(null, after), []);
});
