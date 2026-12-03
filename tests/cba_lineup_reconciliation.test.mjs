import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditCbaLineupReconciliation } from '../scripts/audit_cba_lineup_reconciliation.mjs';

function buildCatalog() {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cba-lineup-audit-'));
	const databasePath = path.join(directory, 'audit.sqlite');
	const database = new DatabaseSync(databasePath);
	database.exec(`
		CREATE TABLE games (id TEXT PRIMARY KEY, season_id TEXT, game_state TEXT,
			home_team_id TEXT, away_team_id TEXT);
		CREATE TABLE game_stints (stint_id TEXT PRIMARY KEY, game_id TEXT, period INTEGER,
			start_clock TEXT, end_clock TEXT, duration_seconds REAL,
			home_lineup_hash TEXT, away_lineup_hash TEXT);
		CREATE TABLE game_play_by_play (game_id TEXT, period INTEGER, clock TEXT,
			event_type TEXT, team_id TEXT, player_id TEXT, secondary_player_id TEXT);
		CREATE TABLE player_game_stats (game_id TEXT, team_id TEXT, player_id TEXT);
	`);
	database.prepare(
		"INSERT INTO games VALUES ('g1', '2026', 'final', 'HOME', 'AWAY')",
	).run();
	const home = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5'];
	const away = ['A0', 'A1', 'A2', 'A3', 'A4', 'A5'];
	for (const player of [...home, ...away]) {
		database.prepare(
			"INSERT INTO player_game_stats VALUES ('g1', ?, ?)",
		).run(player.startsWith('H') ? 'HOME' : 'AWAY', player);
	}
	const insertStint = database.prepare(
		'INSERT INTO game_stints VALUES (?,?,?,?,?,?,?,?)',
	);
	// A six-player home lineup with one leaving event inside the stint.
	insertStint.run('s1', 'g1', 1, '10:00', '09:00', 600.0, JSON.stringify(home), JSON.stringify(away.slice(0, 5)));
	// A six-player home lineup with no substitution inside the stint.
	insertStint.run('s2', 'g1', 1, '09:00', '08:00', 600.0, JSON.stringify(home), JSON.stringify(away.slice(0, 5)));
	// A four-player away lineup with one entering event inside the stint.
	insertStint.run('s3', 'g1', 1, '08:00', '07:00', 600.0, JSON.stringify(home.slice(0, 5)), JSON.stringify(away.slice(0, 4)));
	// A four-player away lineup with two entering events inside the stint.
	insertStint.run('s4', 'g1', 1, '07:00', '06:00', 600.0, JSON.stringify(home.slice(0, 5)), JSON.stringify(away.slice(0, 4)));
	const insertSub = database.prepare(
		'INSERT INTO game_play_by_play VALUES (?,?,?,?,?,?,?)',
	);
	insertSub.run('g1', 1, '09:30', 'SUB', 'HOME', 'H5', 'H0');
	insertSub.run('g1', 1, '07:30', 'SUB', 'AWAY', 'A0', 'A4');
	insertSub.run('g1', 1, '06:45', 'SUB', 'AWAY', 'A1', 'A5');
	// A second entering event inside the same four-player stint makes it ambiguous.
	insertSub.run('g1', 1, '06:30', 'SUB', 'AWAY', 'A2', 'A4');
	database.close();
	return databasePath;
}

test('the CBA substitution log reconciles only one unambiguous event', () => {
	const report = auditCbaLineupReconciliation(buildCatalog());
	assert.equal(report.available, true);
	assert.equal(report.fiveSides, 4);
	assert.equal(report.nonFiveSides, 4);
	assert.equal(report.outcomes.sixPlayer.reconciled.sides, 1);
	assert.equal(report.outcomes.sixPlayer.unresolved.sides, 1);
	assert.equal(report.outcomes.sixPlayer.ambiguous.sides, 0);
	assert.equal(report.outcomes.fourPlayer.reconciled.sides, 1);
	assert.equal(report.outcomes.fourPlayer.ambiguous.sides, 1);
	assert.equal(report.outcomes.fourPlayer.unresolved.sides, 0);
});
