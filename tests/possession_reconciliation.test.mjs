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

test('infers missing rebound subtype from per-player cumulative counter changes', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 10, 'H', 'Jump Ball won by H'),
		event(1, 4, 'H', 'H1 REBOUND (Off:1 Def:0)', [0, 0], { player_id: 'H1', sub_type: null }),
		event(1, 4, 'H', 'H1 REBOUND (Off:2 Def:0)', [0, 0], { player_id: 'H1', sub_type: null }),
		event(1, 5, 'H', 'H turnover'),
		event(1, 4, 'A', 'A1 REBOUND (Off:0 Def:1)', [0, 0], { player_id: 'A1', sub_type: null }),
		event(1, 4, 'A', 'A1 REBOUND (Off:0 Def:2)', [0, 0], { player_id: 'A1', sub_type: null }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 1, unresolved: 0 });
});

test('does not guess when a rebound counter fails to increment', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 10, 'H', 'Jump Ball won by H'),
		event(1, 4, 'H', 'H1 REBOUND (Off:1 Def:0)', [0, 0], { player_id: 'H1', sub_type: null }),
		event(1, 4, 'H', 'H1 REBOUND (Off:1 Def:0)', [0, 0], { player_id: 'H1', sub_type: null }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.equal(result.unresolved, 1);
	assert.ok(result.reasons.includes('unknown-rebound-kind'));
});

test('uses rebound team versus current offense when subtype and counters are absent', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 10, 'H', 'Jump Ball won by H'),
		event(1, 2, 'H', 'MISS H shot'),
		event(1, 4, 'H', 'H Team Rebound', [0, 0]),
		event(1, 2, 'H', 'MISS H second shot'),
		event(1, 4, 'A', 'A Team Rebound', [0, 0]),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 1, unresolved: 0 });
});

test('starts control from a rebound when the prior possession is already closed', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 1, 'H', 'H made shot', [2, 0]),
		event(1, 4, 'A', 'A Team Rebound', [2, 0]),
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

test('ignores an unassigned team rebound between attempts in the same FT trip', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 10, 'H', 'Jump Ball won by H'),
		event(1, 3, 'H', 'MISS Ayton Free Throw 1 of 2', [0, 0]),
		event(1, 4, '0', 'LAKERS Rebound', [0, 0], { player_id: 'H' }),
		event(1, 3, 'H', 'Ayton Free Throw 2 of 2', [1, 0]),
		event(1, 5, 'A', 'A turnover', [1, 0]),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A', homeTeamNames: ['Lakers'], awayTeamNames: ['Suns'] });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 2, away: 1, unresolved: 0 });
});

test('resolves team rebound bookkeeping when the source stores the team ID only in player_id', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 10, 'H', 'Jump Ball won by H'),
		event(1, 3, 'H', 'MISS H Free Throw 1 of 2', [0, 0]),
		event(1, 4, null, 'LAKERS Rebound', [0, 0], { player_id: 'H' }),
		event(1, 3, 'H', 'H Free Throw 2 of 2', [1, 0]),
		event(1, 5, 'A', 'A turnover', [1, 0]),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 2, away: 1, unresolved: 0 });
});

test('does not count an and-one free throw as a second possession', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 1, 'H', 'H made layup', [2, 0], { clock: '07:01' }),
		event(1, 6, 'A', 'A shooting foul', [2, 0], { clock: '07:01' }),
		event(1, 3, 'H', 'H Free Throw 1 of 1', [3, 0], { clock: '07:01' }),
		event(1, 1, 'A', 'A made shot', [3, 2], { clock: '06:40' }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 1, unresolved: 0 });
});

test('a missed and-one FT followed by a defensive rebound does not count the made basket twice', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 1, 'H', 'H made layup', [2, 0], { clock: '07:01' }),
		event(1, 6, 'A', 'A shooting foul', [2, 0], { clock: '07:01' }),
		event(1, 3, 'H', 'MISS H Free Throw 1 of 1', [2, 0], { clock: '07:01' }),
		event(1, 4, 'A', 'A defensive rebound', [2, 0], { clock: '06:58', sub_type: 0 }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 1, unresolved: 0 });
});

test('handles a technical FT inserted before the and-one FT without inventing possession', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 1, 'A', 'A made dunk', [0, 2], { clock: '07:01' }),
		event(1, 6, 'H', 'H shooting foul', [0, 2], { clock: '07:01' }),
		event(1, 6, '0', 'H delay technical', [0, 2], { clock: '07:01' }),
		event(1, 3, 'A', 'A Free Throw Technical', [0, 3], { clock: '07:01' }),
		event(1, 3, 'A', 'A Free Throw 1 of 1', [0, 4], { clock: '07:01' }),
		event(1, 2, 'H', 'MISS H shot', [0, 4], { clock: '06:50' }),
		event(1, 4, 'A', 'A defensive rebound', [0, 4], { clock: '06:48', sub_type: 0 }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 2, unresolved: 0 });
});

test('period-end miss closes a possession only once', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 2, 'H', 'MISS H shot'),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.equal(result.home, 1);
	assert.equal(result.unresolved, 0);
});

test('resolves an excess-timeout turnover whose team ID is stored in player_id', () => {
	const result = countNbaPossessions([
		event(4, 12, null),
		event(4, 5, '0', 'Excess Timeout Turnover', [99, 85], { player_id: 'H' }),
		event(4, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 1, unresolved: 0 });
});

test('technical free throw preserves the known team control', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 10, 'H', 'Jump Ball won by H'),
		event(1, 3, 'A', 'A Free Throw Technical', [1, 0]),
		event(1, 5, 'H', 'H turnover', [1, 0]),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 1, unresolved: 0 });
});

test('recovers technical FT control from the next same-period shot when prior state was cleared', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 1, 'H', 'H made shot', [2, 0]),
		event(1, 6, 'H', 'H delay technical foul'),
		event(1, 3, 'A', 'A Free Throw Technical', [3, 0]),
		event(1, 2, 'A', 'MISS A shot', [3, 0]),
		event(1, 4, 'H', 'H defensive rebound', [3, 0], { sub_type: 0 }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 2, away: 1, unresolved: 0 });
});

test('three flagrant free throws retain offended-team control through its next live action', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 10, 'H', 'Jump Ball won by H'),
		event(1, 3, 'A', 'A Free Throw Flagrant 1 of 3', [1, 0]),
		event(1, 3, 'A', 'A Free Throw Flagrant 2 of 3', [2, 0]),
		event(1, 3, 'A', 'A Free Throw Flagrant 3 of 3', [3, 0]),
		event(1, 5, 'A', 'A turnover'),
		event(1, 2, 'H', 'MISS H three pointer'),
		event(1, 4, 'A', 'A defensive rebound', [3, 0], { sub_type: 0 }),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.deepEqual({ home: result.home, away: result.away, unresolved: result.unresolved }, { home: 1, away: 2, unresolved: 0 });
});

test('period end closes open possession after known-control technical FT', () => {
	const result = countNbaPossessions([
		event(1, 12, null),
		event(1, 5, 'H', 'turnover'),
		event(1, 3, 'A', 'technical free throw'),
		event(1, 13, null),
	], { homeTeamId: 'H', awayTeamId: 'A' });
	assert.equal(result.home, 1);
	assert.equal(result.unresolved, 0);
});
