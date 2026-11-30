import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceScoresForGame } from './provider-score.mjs';

test('reads home and away scores from normalized NBA and European box payloads', () => {
	assert.deepEqual(sourceScoresForGame({ homeTeam: { score: 101 }, awayTeam: { score: 99 } }, { home_team_id: 'h', away_team_id: 'a' }), [101, 99]);
});

test('maps WNBA result-set team scores to the archived home and away team IDs', () => {
	const raw = { resultSets: [{ name: 'TeamStats', headers: ['TEAM_ID', 'PTS'], rowSet: [[2, 91], [1, 87]] }] };
	assert.deepEqual(sourceScoresForGame(raw, { home_team_id: '1', away_team_id: '2' }), [87, 91]);
});

test('rejects a result set without both archived teams instead of guessing by row order', () => {
	const raw = { resultSets: [{ name: 'TeamStats', headers: ['TEAM_ID', 'PTS'], rowSet: [[1, 87], [3, 91]] }] };
	assert.throws(() => sourceScoresForGame(raw, { home_team_id: '1', away_team_id: '2' }), /cannot map both teams/);
});
