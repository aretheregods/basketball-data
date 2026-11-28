import test from 'node:test';
import assert from 'node:assert/strict';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';

const event = (period, type, team, description = '', scores = [0, 0], extra = {}) => ({
	period,
	event_type: type,
	team_id: team,
	description,
	home_score: scores[0],
	away_score: scores[1],
	is_scoring_play: 0,
	...extra,
});

test('counts made shot and turnover as completed possessions', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 10, 'H', 'Jump Ball won by H'),
		event(1, 1, 'H', 'made layup', [2, 0]),
		event(1, 5, 'A', 'bad pass turnover', [2, 0]),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 2, away: 1, unresolved: 0 });
});

test('offensive rebound retains the offense; defensive rebound closes it', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 2, 'H', 'MISS H shot'),
		event(1, 4, 'H', 'H offensive rebound', [0, 0], { sub_type: 1 }),
		event(1, 2, 'H', 'MISS H second shot'),
		event(1, 4, 'A', 'A defensive rebound', [0, 0], { sub_type: 0 }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 1, unresolved: 0 });
});

test('recognizes archived missed shots that retained event type 1', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 1, 'H', 'MISS H 3PT'),
		event(1, 4, 'A', 'A defensive rebound', [0, 0], { sub_type: 0 }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 1, unresolved: 0 });
});

test('final free throw closes only on a score change; missed final FT waits for rebound', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 3, 'H', 'H Free Throw 1 of 2', [0, 0]),
		event(1, 3, 'H', 'H Free Throw 2 of 2', [1, 0]),
		event(1, 3, 'A', 'A Free Throw 1 of 1', [1, 0]),
		event(1, 4, 'H', 'H defensive rebound', [1, 0], { sub_type: 0 }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 2, away: 1, unresolved: 0 });
});

test('period end closes an open possession and flags special FT sequences', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 5, 'H', 'turnover'),
		event(1, 3, 'A', 'technical free throw'),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.equal(result.home, 1);
	assert.equal(result.unresolved, 1);
	assert.ok(result.reasons.includes('special-free-throw-sequence'));
});
