import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { up } from '../src/db/migrations/10_allow_undated_schedule_games.mjs';

test('Europe catalog migration preserves old rows and allows source-undated games', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(`
			CREATE TABLE competitions(id TEXT PRIMARY KEY,name TEXT NOT NULL,type TEXT NOT NULL);
			CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT NOT NULL,country_code TEXT NOT NULL);
			INSERT INTO competitions VALUES ('korisliiga','Finnish Korisliiga','domestic');
			INSERT INTO teams VALUES ('team-a','Team A','FI');
			INSERT INTO teams VALUES ('team-b','Team B','FI');
			CREATE TABLE games (
				id TEXT PRIMARY KEY,competition_id TEXT NOT NULL,season_id TEXT NOT NULL,game_date TEXT NOT NULL,
				home_team_id TEXT NOT NULL,away_team_id TEXT NOT NULL,home_score INTEGER,away_score INTEGER,
				event_type TEXT NOT NULL DEFAULT 'league_game',event_name TEXT,is_special_event INTEGER NOT NULL DEFAULT 0,
				game_state TEXT NOT NULL DEFAULT 'scheduled',scheduled_start TEXT
			);
			INSERT INTO games(id,competition_id,season_id,game_date,home_team_id,away_team_id,home_score,away_score,game_state)
			VALUES ('existing','korisliiga','2026','2026-10-02','team-a','team-b',87,64,'final');
		`);
		up(db, 'finnish_korsiliiga');
		const dateColumn = db.prepare('PRAGMA table_info(games)').all().find((column) => column.name === 'game_date');
		assert.equal(dateColumn.notnull, 0);
		assert.deepEqual({ ...db.prepare('SELECT id,game_date,home_score,away_score,game_state FROM games').get() }, {
			id: 'existing', game_date: '2026-10-02', home_score: 87, away_score: 64, game_state: 'final',
		});
		db.prepare(`INSERT INTO games(id,competition_id,season_id,game_date,home_team_id,away_team_id)
			VALUES ('undated','korisliiga','2026',NULL,'team-a','team-b')`).run();
		assert.equal(db.prepare("SELECT game_date FROM games WHERE id='undated'").get().game_date, null);
		up(db, 'nba');
	} finally {
		db.close();
	}
});
