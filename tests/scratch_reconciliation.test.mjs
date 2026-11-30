import assert from 'node:assert/strict';
import test from 'node:test';
import { compareRows, normalizeComparableValue } from '../src/analysis/scratch-reconciliation.mjs';

test('comparison treats numeric text and SQLite numbers as equal but preserves null versus zero', () => {
	assert.equal(normalizeComparableValue('10.25'), 10.25);
	assert.equal(normalizeComparableValue(null), null);
	const diff = compareRows(
		[{ game_id: 'g1', team_id: 't1', pts: 0, synced: 0 }],
		[{ game_id: 'g1', team_id: 't1', pts: null, synced: 1 }],
		['game_id', 'team_id'],
	);
	assert.equal(diff.changed.length, 1);
	assert.deepEqual(diff.changed[0].fields.pts, { current: 0, rebuilt: null });
	assert.deepEqual(diff.fieldCounts, { pts: 1 });
});

test('comparison reports added and removed stable identities', () => {
	const diff = compareRows(
		[{ id: 'old', value: 1 }],
		[{ id: 'new', value: 2 }],
		['id'],
	);
	assert.deepEqual(diff.added.map((row) => row.id), ['new']);
	assert.deepEqual(diff.removed.map((row) => row.id), ['old']);
	assert.deepEqual(diff.changed, []);
});
