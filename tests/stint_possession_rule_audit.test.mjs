import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
	auditStintPossessionRule,
	stintRuleVerdict,
	summarise,
} from '../scripts/audit_stint_possession_rule.mjs';

/**
 * @description Builds a one-game catalog whose stored stint total is given.
 * @param {string} databasePath - Path to create.
 * @param {number} stintPossessions - Stored possession total for the game.
 * @returns {Promise<void>} Resolves when the catalog is written.
 */
async function writeCatalog(databasePath, stintPossessions) {
	const db = new DatabaseSync(databasePath);
	db.exec(`
		CREATE TABLE games (id TEXT PRIMARY KEY, season_id TEXT);
		CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, fga REAL, oreb REAL, tov REAL, fta REAL);
		CREATE TABLE game_stints (stint_id TEXT PRIMARY KEY, game_id TEXT, duration_seconds REAL, possessions REAL);
	`);
	db.prepare('INSERT INTO games VALUES (?, ?)').run('g1', '2026');
	db.prepare('INSERT INTO team_game_stats VALUES (?, ?, ?, ?, ?, ?)').run('g1', 'H', 40, 5, 5, 10);
	db.prepare('INSERT INTO team_game_stats VALUES (?, ?, ?, ?, ?, ?)').run('g1', 'A', 40, 5, 5, 10);
	db.prepare('INSERT INTO game_stints VALUES (?, ?, ?, ?)').run('s1', 'g1', 300, stintPossessions);
	db.close();
}

test('summarise reports median and p95 without assuming sorted input', () => {
	const summary = summarise([3, 1, 2, 4]);
	assert.equal(summary.count, 4);
	assert.equal(summary.mae, 2.5);
	assert.equal(summary.median, 2.5);
	assert.equal(summary.maxAbsolute, 4);
});

test('a catalog that subtracts offensive rebounds matches the deduction', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stint-rule-'));
	try {
		const databasePath = path.join(directory, 'corrected.sqlite');
		// Corrected: 80 FGA + 0.44 * 20 FTA - 10 OREB + 10 TOV = 88.8.
		await writeCatalog(databasePath, 88.8);
		const audit = auditStintPossessionRule(databasePath);
		assert.equal(audit.games, 1);
		assert.equal(audit.withOrebDeduction.mae, 0);
		assert.equal(audit.withoutOrebDeduction.mae, 10);
		assert.deepEqual(stintRuleVerdict(audit), { subtractsOffensiveRebounds: true, reason: null });
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
	t.diagnostic('corrected catalog scored');
});

test('a catalog that omits the deduction is named as un-deducted', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stint-rule-'));
	try {
		const databasePath = path.join(directory, 'uncorrected.sqlite');
		await writeCatalog(databasePath, 98.8);
		const audit = auditStintPossessionRule(databasePath);
		assert.equal(audit.withOrebDeduction.mae, 10);
		assert.equal(audit.withoutOrebDeduction.mae, 0);
		assert.deepEqual(stintRuleVerdict(audit), { subtractsOffensiveRebounds: false, reason: null });
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
	t.diagnostic('uncorrected catalog scored');
});
