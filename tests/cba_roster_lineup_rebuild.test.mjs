import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditCbaRosterLineupRebuild } from '../scripts/audit_cba_roster_lineup_rebuild.mjs';

test('CBA roster-lineup audit reports safe suffix mapping without modifying SQLite', () => {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cba-roster-lineup-'));
	const gameId = 'CBA2026_test';
	const home = ['甲', '乙', '丙', '丁', '戊'];
	const away = ['A', 'B', 'C', 'D', 'E'];
	const players = [
		...home.map((cnAlias, index) => ({ playerId: `h${index + 1}`, cnAlias, gameStart: 1, side: 'home' })),
		{ playerId: 'h6', cnAlias: '杨', gameStart: 0, side: 'home' },
		...away.map((cnAlias, index) => ({ playerId: `a${index + 1}`, cnAlias, gameStart: 1, side: 'away' })),
	];
	fs.writeFileSync(path.join(scratch, `${gameId}.json`), JSON.stringify({
		homeTeamId: 'home', awayTeamId: 'away', players,
		events: [
			{ quarterNum: 1, minutes: 8, seconds: 0, textualFormat: '主队换人，卡梅隆·杨换下了甲', playerCNNames: ['卡梅隆·杨', '甲'], type: 1, homeScore: 0, visitorScore: 0 },
			{ quarterNum: 1, minutes: 7, seconds: 0, textualFormat: '乙带球上篮得分', playerCNNames: ['乙'], type: 1, homeScore: 2, visitorScore: 0 },
		],
	}));

	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT, season_id TEXT, home_team_id TEXT, away_team_id TEXT);
		CREATE TABLE game_play_by_play (game_id TEXT);
		CREATE TABLE player_game_stats (game_id TEXT, team_id TEXT, player_id TEXT, player_name TEXT, min TEXT, season TEXT, start_position TEXT);
		CREATE TABLE game_stints (game_id TEXT, home_lineup_hash TEXT, away_lineup_hash TEXT, duration_seconds REAL);
		INSERT INTO games VALUES ('CBA2026_test','2026','home','away');
		INSERT INTO game_play_by_play VALUES ('CBA2026_test');
		INSERT INTO game_stints VALUES ('CBA2026_test','["h1","h2","h3","h4","h5"]','["a1","a2","a3","a4","a5"]',60);
	`);
	const player = db.prepare('INSERT INTO player_game_stats VALUES (?,?,?,?,?,?,?)');
	for (const [team, ids] of [['home', ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']], ['away', ['a1', 'a2', 'a3', 'a4', 'a5']]]) {
		for (const [index, id] of ids.entries()) player.run('CBA2026_test', team, id, id, '1', '2026', index < 5 ? 'STARTER' : '');
	}
	try {
		const report = auditCbaRosterLineupRebuild(db, '2026', scratch);
		assert.equal(report.capturesAvailable, 1);
		assert.equal(report.substitutionTextRows, 1);
		assert.equal(report.classifiedSubstitutionRows, 1);
		assert.equal(report.uniqueSuffixActorMappings, 1);
		assert.deepEqual(report.unresolvedSubstitutionActors, []);
		assert.equal(report.inMemoryRebuild.fiveOnFiveStints, 1);
		assert.equal(report.inMemoryRebuild.rosterResolvedPositiveDurationFiveOnFive, 1);
		assert.equal(db.prepare('SELECT COUNT(*) AS count FROM game_stints').get().count, 1);
	} finally {
		db.close();
		fs.rmSync(scratch, { recursive: true, force: true });
	}
});
