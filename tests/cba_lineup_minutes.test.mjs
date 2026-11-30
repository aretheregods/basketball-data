import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditCbaLineupMinutes } from '../scripts/audit_cba_lineup_minutes.mjs';

test('CBA lineup-minute audit treats 5v5-derived minutes as a lower bound', () => {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT, season_id TEXT, home_team_id TEXT, away_team_id TEXT);
	CREATE TABLE game_play_by_play (game_id TEXT);
		CREATE TABLE player_game_stats (game_id TEXT, team_id TEXT, player_id TEXT, player_name TEXT, min TEXT, season TEXT);
		CREATE TABLE game_stints (game_id TEXT, home_lineup_hash TEXT, away_lineup_hash TEXT, duration_seconds REAL);
		INSERT INTO games VALUES ('g','2026','h','a');
	INSERT INTO game_play_by_play VALUES ('g');
		INSERT INTO game_stints VALUES ('g','["h1","h2","h3","h4","h5"]','["a1","a2","a3","a4","a5"]',600);
	`);
	const insert = db.prepare('INSERT INTO player_game_stats VALUES (?,?,?,?,?,?)');
	for (const team of ['h', 'a']) {
		for (let index = 1; index <= 5; index++) insert.run('g', team, `${team}${index}`, `Player ${team}${index}`, '10:00', '2026');
	}
	insert.run('g', 'h', 'h6', 'Player h6', '2:00', '2026');
	const report = auditCbaLineupMinutes(db);
	assert.equal(report.summary.fiveOnFivePositiveDurationStints, 1);
	assert.equal(report.summary.rosterResolvedPositiveDurationStints, 1);
	assert.equal(report.summary.comparablePlayers, 11);
	assert.equal(report.summary.overcoveredByMoreThanOneMinute, 0);
	assert.equal(report.summary.undercoveredByMoreThanOneMinute, 1);
	db.close();
});
