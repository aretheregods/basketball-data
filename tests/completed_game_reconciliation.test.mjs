import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
	planCompletedGameReconciliation,
	applyCompletedGameReconciliation,
} from '../scripts/reconcile_completed_games.mjs';

/**
 * @description Builds an in-memory league database with a game and its two team rows.
 * @param {Object} [options] - Fixture overrides.
 * @param {string} [options.state] - Stored catalog game_state.
 * @param {string[]} [options.teamIds] - Team rows written for the game.
 * @param {Array<number|null>} [options.points] - Points for each team row.
 * @param {number|null} [options.homeScore] - Stored home score.
 * @param {number|null} [options.awayScore] - Stored away score.
 * @param {string} [options.gameDate] - Catalog date.
 * @returns {{db: DatabaseSync, close: () => void}} Fixture.
 */
function fixture({ state = 'scheduled', teamIds = ['home', 'away'], points = [101, 98], homeScore = null, awayScore = null, gameDate = '2026-04-12' } = {}) {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT PRIMARY KEY, game_date TEXT, game_state TEXT NOT NULL DEFAULT 'scheduled',
			home_team_id TEXT, away_team_id TEXT, home_score INTEGER, away_score INTEGER);
		CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, pts INTEGER);
	`);
	db.prepare('INSERT INTO games (id, game_date, game_state, home_team_id, away_team_id, home_score, away_score) VALUES (?,?,?,?,?,?,?)')
		.run('g1', gameDate, state, 'home', 'away', homeScore, awayScore);
	const insert = db.prepare('INSERT INTO team_game_stats (game_id, team_id, pts) VALUES (?,?,?)');
	teamIds.forEach((teamId, index) => insert.run('g1', teamId, points[index] ?? null));
	return { db, close: () => db.close() };
}

test('plans a final state and scores from a complete two-team box score', () => {
	const { db, close } = fixture();
	try {
		const plan = planCompletedGameReconciliation(db, '2026-12-02');
		assert.equal(plan.scanned, 1);
		assert.deepEqual(plan.blocked, []);
		assert.deepEqual(plan.ready.map((game) => ({ id: game.id, home: game.homeScore, away: game.awayScore, previousState: game.previousState })), [
			{ id: 'g1', home: 101, away: 98, previousState: 'scheduled' },
		]);
	} finally {
		close();
	}
});

test('writes the reconciled state and is idempotent on a rerun', () => {
	const { db, close } = fixture({ homeScore: 101 });
	try {
		const plan = planCompletedGameReconciliation(db, '2026-12-02');
		assert.equal(applyCompletedGameReconciliation(db, plan.ready), 1);
		const stored = { ...db.prepare('SELECT game_state, home_score, away_score FROM games').get() };
		assert.deepEqual(stored, { game_state: 'final', home_score: 101, away_score: 98 });
		assert.equal(applyCompletedGameReconciliation(db, planCompletedGameReconciliation(db, '2026-12-02').ready), 0);
	} finally {
		close();
	}
});

test('blocks one-sided boxes, missing points, identity mismatch and score conflicts', () => {
	for (const options of [
		{ teamIds: ['home'] },
		{ points: [101, null] },
		{ teamIds: ['home', 'other'] },
		{ homeScore: 105 },
	]) {
		const { db, close } = fixture(options);
		try {
			const plan = planCompletedGameReconciliation(db, '2026-12-02');
			assert.equal(plan.ready.length, 0);
			assert.equal(plan.blocked.length, 1);
		} finally {
			close();
		}
	}
});

test('never treats a today-or-future game or an already-final game as completed evidence', () => {
	const future = fixture({ gameDate: '2026-12-02' });
	const final = fixture({ state: 'final', homeScore: 101, awayScore: 98 });
	try {
		assert.equal(planCompletedGameReconciliation(future.db, '2026-12-02').scanned, 0);
		assert.equal(planCompletedGameReconciliation(final.db, '2026-12-02').scanned, 0);
	} finally {
		future.close();
		final.close();
	}
});
