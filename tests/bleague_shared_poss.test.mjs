import test from 'node:test';
import assert from 'node:assert/strict';

import { deriveSharedPossession } from '../scripts/diagnose_bleague_possession_gap.mjs';

test('the shared possession is the average of both sides\' box formulas', () => {
	assert.equal(deriveSharedPossession([70, 74]), 72);
	assert.equal(deriveSharedPossession([71.5, 68.25]), 69.875);
	assert.equal(deriveSharedPossession([74.2, 74.2]), 74.2);
});

test('a game with one side has no shared possession', () => {
	assert.equal(deriveSharedPossession([70]), null);
	assert.equal(deriveSharedPossession([]), null);
});
