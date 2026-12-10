import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { auditLeague } from '../scripts/audit_league_freshness.mjs';

/**
 * @description Builds a throwaway catalog with the columns the freshness audit reads.
 * @param {Array<{id: string, date: string, state: string, home: number | null, away: number | null, start: string | null}>} games
 * @returns {string} Database path.
 */
function fixture(games) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'freshness-audit-'));
	const databasePath = path.join(root, 'LEAGUE.sqlite');
	const db = new DatabaseSync(databasePath);
	db.exec('CREATE TABLE games(id TEXT PRIMARY KEY, game_date TEXT, game_state TEXT, home_score INTEGER, away_score INTEGER, scheduled_start TEXT);');
	const insert = db.prepare('INSERT INTO games VALUES (?, ?, ?, ?, ?, ?)');
	for (const game of games) insert.run(game.id, game.date, game.state, game.home, game.away, game.start);
	db.close();
	return databasePath;
}

test('a catalog whose past tips are still scheduled is a finding, not a healthy state', () => {
	const now = new Date('2026-12-10T12:00:00Z');
	const databasePath = fixture([
		{ id: 'a', date: '2026-12-09', state: 'scheduled', home: null, away: null, start: '2026-12-09T18:00:00Z' },
		{ id: 'b', date: '2026-12-09', state: 'scheduled', home: null, away: null, start: '2026-12-09T19:00:00Z' },
		{ id: 'c', date: '2026-12-08', state: 'final', home: 88, away: 90, start: '2026-12-08T18:00:00Z' },
	]);
	try {
		const result = auditLeague({ databasePath, code: 'TEST', now });
		assert.equal(result.metrics.scheduled_past_tipoff, 2);
		assert.equal(result.metrics.latest_final_date, '2026-12-08');
		assert.equal(result.metrics.active, 1);
		assert.ok(result.violations.some((line) => line.includes('still \'scheduled\'')));
	} finally {
		fs.rmSync(path.dirname(databasePath), { recursive: true, force: true });
	}
});

test('a game that tipped off minutes ago is not yet a finding', () => {
	const now = new Date('2026-12-10T12:00:00Z');
	const databasePath = fixture([
		{ id: 'a', date: '2026-12-10', state: 'scheduled', home: null, away: null, start: '2026-12-10T11:30:00Z' },
		{ id: 'b', date: '2026-12-09', state: 'final', home: 100, away: 99, start: '2026-12-09T18:00:00Z' },
	]);
	try {
		const result = auditLeague({ databasePath, code: 'TEST', now });
		assert.equal(result.metrics.scheduled_past_tipoff, 0);
		assert.deepEqual(result.violations, []);
	} finally {
		fs.rmSync(path.dirname(databasePath), { recursive: true, force: true });
	}
});

test('an old cancelled fixture outside the active window does not fail forever', () => {
	const now = new Date('2026-12-10T12:00:00Z');
	const databasePath = fixture([
		{ id: 'a', date: '2026-04-05', state: 'scheduled', home: null, away: null, start: '2026-04-05T14:00:00Z' },
		{ id: 'b', date: '2026-12-09', state: 'final', home: 91, away: 87, start: '2026-12-09T18:00:00Z' },
	]);
	try {
		const result = auditLeague({ databasePath, code: 'TEST', now });
		assert.equal(result.metrics.scheduled_past_tipoff, 0);
		assert.deepEqual(result.violations, []);
	} finally {
		fs.rmSync(path.dirname(databasePath), { recursive: true, force: true });
	}
});

test('a final without both scores is a finding, and an idle league is not', () => {
	const now = new Date('2026-12-10T12:00:00Z');
	const databasePath = fixture([
		{ id: 'a', date: '2026-12-09', state: 'final', home: 88, away: null, start: '2026-12-09T18:00:00Z' },
	]);
	const idlePath = fixture([
		{ id: 'b', date: '2026-10-31', state: 'final', home: 70, away: 71, start: '2026-10-31T18:00:00Z' },
	]);
	try {
		const result = auditLeague({ databasePath, code: 'TEST', now });
		assert.equal(result.metrics.finals_without_scores, 1);
		assert.ok(result.violations.some((line) => line.includes('carry no score')));
		// An off-season league has a zero-day window, so no freshness violation is raised for
		// having no recent final.
		const idle = auditLeague({ databasePath: idlePath, code: 'IDLE', now });
		assert.equal(idle.metrics.active, 0);
		assert.ok(!idle.violations.some((line) => line.includes('older than')));
	} finally {
		fs.rmSync(path.dirname(databasePath), { recursive: true, force: true });
		fs.rmSync(path.dirname(idlePath), { recursive: true, force: true });
	}
});

test('a missing catalog is reported rather than treated as empty', () => {
	const result = auditLeague({ databasePath: '/nonexistent/LEAGUE.sqlite', code: 'TEST', now: new Date() });
	assert.equal(result.present, false);
	assert.ok(result.violations[0].includes('catalog is missing'));
});
