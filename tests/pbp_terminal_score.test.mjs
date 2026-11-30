import assert from 'node:assert/strict';
import test from 'node:test';
import { terminalScoreMatchesCatalog } from '../src/stages/2-transform.mjs';

test('PBP terminal score uses transformer order for same-clock events', () => {
	const events = [
		{ period: 4, seconds_remaining: 0, event_id: 'game_pbp_60_1073', home_score: 97, away_score: 90 },
		{ period: 4, seconds_remaining: 0, event_id: 'game_pbp_9_1058', home_score: 98, away_score: 90 },
	];
	assert.equal(terminalScoreMatchesCatalog(events, { home_score: 98, away_score: 90 }), true);
	assert.equal(terminalScoreMatchesCatalog([...events].reverse(), { home_score: 98, away_score: 90 }), false);
});
