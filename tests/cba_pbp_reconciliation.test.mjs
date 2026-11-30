import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditCbaPbpDatabase } from '../scripts/audit_cba_pbp_reconciliation.mjs';

function fixtureDatabase() {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT, season_id TEXT, home_team_id TEXT, away_team_id TEXT, home_score INTEGER, away_score INTEGER);
		CREATE TABLE game_play_by_play (game_id TEXT, period INTEGER, clock TEXT, home_score INTEGER, away_score INTEGER);
		CREATE TABLE game_stints (game_id TEXT, period INTEGER, duration_seconds REAL, home_pts INTEGER, away_pts INTEGER, possessions REAL);
		CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, fga REAL, oreb REAL, tov REAL, fta REAL);
		INSERT INTO games VALUES ('g1','2026','home','away',10,8);
		INSERT INTO game_play_by_play VALUES
			('g1',1,'10:00',0,0),('g1',1,'0:00',0,0),
			('g1',2,'10:00',0,0),('g1',2,'0:00',0,0),
			('g1',3,'10:00',0,0),('g1',3,'0:00',0,0),
			('g1',4,'10:00',0,0),('g1',4,'0:00',10,8);
		INSERT INTO game_stints VALUES
			('g1',1,600,0,0,10),('g1',2,600,0,0,10),
			('g1',3,600,0,0,10),('g1',4,600,10,8,10);
		INSERT INTO team_game_stats VALUES ('g1','home',20,2,1,4),('g1','away',18,1,1,2);
	`);
	return db;
}

test('CBA reconciliation accepts final score, stint points, FIBA duration, and paired estimate', () => {
	const db = fixtureDatabase();
	const report = auditCbaPbpDatabase(db);
	assert.equal(report.summary.gamesWithPbp, 1);
	assert.equal(report.summary.terminalScoreReconciled, 1);
	assert.equal(report.summary.stintScoreReconciled, 1);
	assert.equal(report.summary.durationReconciled, 1);
	assert.equal(report.summary.possessionCompared, 1);
	assert.deepEqual(report.failures, []);
	db.close();
});

test('CBA reconciliation reports score and duration mismatches', () => {
	const db = fixtureDatabase();
	db.prepare("UPDATE game_stints SET duration_seconds=599,home_pts=9 WHERE game_id='g1' AND period=4").run();
	const report = auditCbaPbpDatabase(db);
	assert.equal(report.summary.terminalScoreReconciled, 1);
	assert.equal(report.summary.stintScoreReconciled, 0);
	assert.equal(report.summary.durationReconciled, 0);
	assert.deepEqual(report.failures.map(({ reason }) => reason).sort(), ['period_duration_mismatch', 'stint_score_mismatch']);
	db.close();
});
