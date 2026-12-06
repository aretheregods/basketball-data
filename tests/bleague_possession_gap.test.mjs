import test from 'node:test';
import assert from 'node:assert/strict';

import { freeThrowRowsWithOrdinal } from '../scripts/diagnose_bleague_possession_gap.mjs';

test('B.League free-throw rows state no ordinal, so the trip is the only evidence', () => {
	assert.equal(freeThrowRowsWithOrdinal([
		{ event_type: 'FTM', description: '#8 クック フリースロー○ (5点)' },
		{ event_type: 'FTA', description: '#9 エル ダーウィッチ フリースロー×' },
	]), 0);
	assert.equal(freeThrowRowsWithOrdinal([{ event_type: 'FTA', description: 'free throw (2 of 2)' }]), 1);
	// A shot row that mentions a count is not a free throw.
	assert.equal(freeThrowRowsWithOrdinal([{ event_type: '2FGA', description: 'shot (1 of 2)' }]), 0);
});
