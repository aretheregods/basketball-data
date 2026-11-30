import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditCbaTransitionCases } from '../scripts/audit_cba_transition_cases.mjs';

test('CBA transition audit joins provider PBP and box captures without mutating the database', () => {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cba-transition-audit-'));
	const pbpDirectory = path.join(scratch, 'pbp');
	const boxDirectory = path.join(scratch, 'box');
	fs.mkdirSync(pbpDirectory);
	fs.mkdirSync(boxDirectory);
	const gameId = 'CBA2026_test';
	fs.writeFileSync(path.join(pbpDirectory, `${gameId}.json`), JSON.stringify({
		players: [
			{ playerId: 'h1', cnAlias: '甲', gameStart: 1, side: 'home' },
			{ playerId: 'h2', cnAlias: '乙', gameStart: 0, side: 'home' },
		],
		events: [{ quarterNum: 1, minutes: 5, seconds: 0, playerCNNames: ['甲'], textualFormat: '主队换人，乙换下了甲' }],
	}));
	fs.writeFileSync(path.join(boxDirectory, 'test.json'), JSON.stringify({
		homeCounts: [{ playerId: 'h1', upTime: 60 }], visitingCounts: [],
	}));

	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT, season_id TEXT, home_team_id TEXT, away_team_id TEXT);
		CREATE TABLE game_play_by_play (game_id TEXT);
		CREATE TABLE player_game_stats (game_id TEXT, team_id TEXT, player_id TEXT, player_name TEXT, min TEXT, season TEXT);
		CREATE TABLE game_stints (game_id TEXT, home_lineup_hash TEXT, away_lineup_hash TEXT, duration_seconds REAL);
		INSERT INTO games VALUES ('CBA2026_test','2026','home','away');
		INSERT INTO game_play_by_play VALUES ('CBA2026_test');
		INSERT INTO game_stints VALUES ('CBA2026_test','["h1","h2","h3","h4","h5"]','["a1","a2","a3","a4","a5"]',600);
	`);
	const player = db.prepare('INSERT INTO player_game_stats VALUES (?,?,?,?,?,?)');
	player.run(gameId, 'home', 'h1', '甲', '1.0', '2026');
	for (const team of ['home', 'away']) {
		for (let index = team === 'home' ? 2 : 1; index <= 5; index++) {
			const id = `${team === 'home' ? 'h' : 'a'}${index}`;
			player.run(gameId, team, id, id, '10.0', '2026');
		}
	}
	const before = db.prepare('SELECT COUNT(*) AS count FROM game_stints').get().count;
	try {
		const report = auditCbaTransitionCases(db, '2026', pbpDirectory, boxDirectory, 1);
		assert.equal(report.cases.length, 1);
		assert.equal(report.cases[0].playerSourceRowAvailable, true);
		assert.equal(report.cases[0].providerBoxUpTimeSeconds, 60);
		assert.equal(report.cases[0].providerMinutesFromUpTime, 1);
		assert.equal(report.cases[0].substitutionDiagnostics.textRowsWithSubstitutionMarker, 1);
		assert.equal(report.cases[0].substitutionDiagnostics.classifiedRows, 1);
		assert.equal(report.cases[0].substitutionDiagnostics.unresolvedIncomingNames.length, 0);
		assert.equal(report.cases[0].substitutionDiagnostics.unresolvedOutgoingNames.length, 0);
		assert.equal(report.cases[0].substitutionRows[0].direction, 'out');
		assert.equal(db.prepare('SELECT COUNT(*) AS count FROM game_stints').get().count, before);
	} finally {
		db.close();
		fs.rmSync(scratch, { recursive: true, force: true });
	}
});
