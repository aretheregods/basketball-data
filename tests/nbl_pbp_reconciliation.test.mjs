import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditNblPbpDatabase } from '../scripts/audit_nbl_pbp_reconciliation.mjs';

function fixtureDatabase() {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT, season_id TEXT, game_state TEXT, home_team_id TEXT, away_team_id TEXT, home_score REAL, away_score REAL);
		CREATE TABLE game_play_by_play (event_id TEXT, game_id TEXT, period INTEGER, seconds_remaining REAL, home_score REAL, away_score REAL, event_type TEXT, sub_type TEXT, player_id TEXT);
		CREATE TABLE game_stints (game_id TEXT, period INTEGER, duration_seconds REAL, home_pts REAL, away_pts REAL, possessions REAL);
		CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, season TEXT, fga REAL, oreb REAL, tov REAL, fta REAL);
		INSERT INTO games VALUES ('O2026_test', '2026', 'final', 'home', 'away', 80, 70);
		INSERT INTO game_play_by_play VALUES ('O2026_test_pbp_9','O2026_test',1,0,20,17,'2FGM','Jump Shot','p1');
		INSERT INTO game_play_by_play VALUES ('O2026_test_pbp_20','O2026_test',2,0,40,35,'3FGA','Jump Shot','p2');
		INSERT INTO game_play_by_play VALUES ('O2026_test_pbp_30','O2026_test',3,0,60,52,'ORB','Offensive',NULL);
		INSERT INTO game_play_by_play VALUES ('O2026_test_pbp_60','O2026_test',4,0,80,70,'TOV','Bad Pass',NULL);
		INSERT INTO team_game_stats VALUES ('O2026_test','home','2026',40,5,4,10);
		INSERT INTO team_game_stats VALUES ('O2026_test','away','2026',39,4,5,12);
	`);
	const stint = db.prepare('INSERT INTO game_stints VALUES (?, ?, ?, ?, ?, ?)');
	for (let period = 1; period <= 4; period++) stint.run('O2026_test', period, 600, 20, 17.5, 40);
	return db;
}

test('NBL PBP reconciliation uses numeric provider sequence and FIBA overtime periods', () => {
	const db = fixtureDatabase();
	const report = auditNblPbpDatabase(db, '2026');
	assert.equal(report.summary.gamesWithPbp, 1);
	assert.equal(report.summary.eventScoreReconciled, 1);
	assert.equal(report.summary.stintScoreReconciled, 1);
	assert.equal(report.summary.durationReconciled, 1);
	assert.equal(report.summary.possessionCompared, 1);
	assert.equal(report.summary.meanSignedPossessionDifference, 71.32);
	assert.equal(report.largestPossessionResiduals[0].gameId, 'O2026_test');
	assert.deepEqual(report.eventComponentReconciliation.pbpEventComponentTotals, { fga: 2, fta: 0, oreb: 1, tov: 1 });
	assert.deepEqual(report.eventComponentReconciliation.attributedPbpEventComponentTotals, { fga: 2, fta: 0, oreb: 0, tov: 0 });
	assert.deepEqual(report.failures, []);
	db.prepare("UPDATE games SET home_score=85, away_score=75 WHERE id='O2026_test'").run();
	assert.equal(auditNblPbpDatabase(db, '2026').summary.eventScoreReconciled, 0);
	db.close();
});

test('NBL duration reconciliation counts provider overtime period IDs as five-minute periods', () => {
	const db = fixtureDatabase();
	db.prepare("INSERT INTO game_play_by_play VALUES ('O2026_test_pbp_61','O2026_test',11,0,80,70,'period','End',NULL)").run();
	db.prepare("INSERT INTO game_stints VALUES ('O2026_test',11,300,0,0,0)").run();
	const report = auditNblPbpDatabase(db, '2026');
	assert.equal(report.summary.durationReconciled, 1);
	db.close();
});
