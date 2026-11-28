import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pruneMissingCatalogGames } from '../src/stages/3-load.mjs';

test('authoritative catalog reconciliation prunes stale games and dependent rows only in its season', () => {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT PRIMARY KEY, competition_id TEXT, season_id TEXT);
		CREATE TABLE team_game_stats (game_id TEXT, points INTEGER);
		CREATE TABLE game_play_by_play (game_id TEXT, event_id TEXT);
		INSERT INTO games VALUES ('keep','nbl','2026'),('stale','nbl','2026'),('other-season','nbl','2027');
		INSERT INTO team_game_stats VALUES ('keep',80),('stale',70),('other-season',90);
		INSERT INTO game_play_by_play VALUES ('stale','event-1'),('other-season','event-2');
	`);

	assert.equal(pruneMissingCatalogGames(db, { competition_id: 'nbl', season_id: '2026', game_ids: ['keep'] }), 1);
	assert.deepEqual(db.prepare('SELECT id FROM games ORDER BY id').all().map(row => row.id), ['keep', 'other-season']);
	assert.deepEqual(db.prepare('SELECT game_id FROM team_game_stats ORDER BY game_id').all().map(row => row.game_id), ['keep', 'other-season']);
	assert.deepEqual(db.prepare('SELECT game_id FROM game_play_by_play').all().map(row => row.game_id), ['other-season']);
	assert.equal(pruneMissingCatalogGames(db, { competition_id: 'nbl', season_id: '2026', game_ids: ['keep'] }), 0);
	db.close();
});

test('authoritative catalog reconciliation rejects incomplete scopes', () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE games (id TEXT PRIMARY KEY, competition_id TEXT, season_id TEXT)');
	assert.throws(() => pruneMissingCatalogGames(db, { competition_id: 'nbl', season_id: '2026' }), /game_ids/);
	db.close();
});
