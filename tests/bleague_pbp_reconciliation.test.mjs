import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditBLeaguePbpDatabase } from '../scripts/audit_bleague_pbp_reconciliation.mjs';

function fixtureDatabase() {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT, season_id TEXT, home_team_id TEXT, away_team_id TEXT, home_score REAL, away_score REAL);
		CREATE TABLE game_play_by_play (game_id TEXT, period INTEGER, event_type TEXT, home_score REAL, away_score REAL);
		CREATE TABLE game_stints (game_id TEXT, period INTEGER, duration_seconds REAL, home_pts REAL, away_pts REAL, possessions REAL);
		CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, season TEXT, fga REAL, oreb REAL, tov REAL, fta REAL);
		INSERT INTO games VALUES ('BLEAGUE2026_test', '2026', 'home', 'away', 80, 70);
		INSERT INTO game_play_by_play VALUES ('BLEAGUE2026_test', 4, 'GAME_END', 80, 70);
		INSERT INTO team_game_stats VALUES ('BLEAGUE2026_test', 'home', '2026', 10, 2, 1, 4);
		INSERT INTO team_game_stats VALUES ('BLEAGUE2026_test', 'away', '2026', 9, 1, 2, 5);
	`);
	const stint = db.prepare('INSERT INTO game_stints VALUES (?, ?, ?, ?, ?, ?)');
	for (let period = 1; period <= 4; period++) stint.run('BLEAGUE2026_test', period, 600, 20, 17.5, 5.75);
	return db;
}

test('B.League reconciliation accepts a final-score and full-game-duration match', () => {
	const db = fixtureDatabase();
	const report = auditBLeaguePbpDatabase(db, '2026');
	assert.equal(report.summary.gamesWithPbp, 1);
	assert.equal(report.summary.eventScoreReconciled, 1);
	assert.equal(report.summary.stintScoreReconciled, 1);
	assert.equal(report.summary.durationReconciled, 1);
	assert.equal(report.summary.possessionCompared, 1);
	assert.ok(report.summary.maxAbsolutePossessionDifference < 0.1);
	db.close();
});

test('B.League reconciliation reports score and exposure failures without discarding the game', () => {
	const db = fixtureDatabase();
	db.prepare("UPDATE game_play_by_play SET home_score=79 WHERE game_id='BLEAGUE2026_test'").run();
	db.prepare("UPDATE game_stints SET home_pts=19 WHERE game_id='BLEAGUE2026_test' AND period=4").run();
	db.prepare("UPDATE game_stints SET duration_seconds=599 WHERE game_id='BLEAGUE2026_test' AND period=4").run();
	const report = auditBLeaguePbpDatabase(db, '2026');
	assert.equal(report.summary.gamesWithPbp, 1);
	assert.equal(report.summary.eventScoreReconciled, 0);
	assert.equal(report.summary.stintScoreReconciled, 0);
	assert.equal(report.summary.durationReconciled, 0);
	assert.deepEqual(report.failures.map(({ reason }) => reason).sort(), ['duration_mismatch', 'event_score_mismatch', 'stint_score_mismatch']);
	db.close();
});
