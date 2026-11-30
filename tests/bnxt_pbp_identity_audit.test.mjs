import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { auditBnxtPbpIdentity } from '../scripts/audit_bnxt_pbp_identity.mjs';

test('BNXT identity audit accepts unique same-team initial-surname matches and keeps ambiguity unresolved', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bnxt-identity-audit-'));
	const databasePath = path.join(directory, 'fixture.sqlite');
	const db = new DatabaseSync(databasePath);
	try {
		db.exec(`CREATE TABLE player_game_stats(game_id TEXT,team_id TEXT,player_id TEXT,player_name TEXT,league TEXT,season TEXT);
			CREATE TABLE games(id TEXT,competition_id TEXT,season_id TEXT);
			CREATE TABLE game_play_by_play(event_id TEXT,game_id TEXT,team_id TEXT,player_id TEXT,event_type TEXT,description TEXT);`);
		db.prepare('INSERT INTO games VALUES (?,?,?)').run('g1', 'bnxt', '2027');
		const player = db.prepare('INSERT INTO player_game_stats VALUES (?,?,?,?,?,?)');
		player.run('g1', 't1', 'jacquez-ramello-yow', 'Jacquez Ramello Yow', 'bnxt', '2027');
		player.run('g1', 't1', 'john-yow', 'John Yow', 'bnxt', '2027');
		player.run('g1', 't2', 'dylan-james-arnett', 'Dylan James Arnett', 'bnxt', '2027');
		const event = db.prepare('INSERT INTO game_play_by_play VALUES (?,?,?,?,?,?)');
		event.run('e1', 'g1', 't1', 'J. Yow', '2FGM', 'shot');
		event.run('e2', 'g1', 't2', 'D. Arnett', 'SUB', 'substitution');
		event.run('e3', 'g1', 't1', 'X. Unknown', 'TOV', 'turnover');
	} finally { db.close(); }
	try {
		const result = auditBnxtPbpIdentity(databasePath, ['2027']);
		assert.deepEqual(result.counts, { total: 3, exactIdOrName: 0, uniqueInitialSurname: 1, ambiguousInitialSurname: 1, unmatched: 1, missingSameTeamRoster: 0 });
		assert.equal(result.examples.ambiguous[0].actor, 'J. Yow');
		assert.equal(result.examples.unmatched[0].actor, 'X. Unknown');
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});
