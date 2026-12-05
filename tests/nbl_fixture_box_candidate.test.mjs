import test from 'node:test';
import assert from 'node:assert/strict';

import {
	NBL_FIXTURE_BOX_ACCEPTANCE,
	NBL_FIXTURE_BOX_EVENT_QUERY,
	evaluateFixtureBoxAcceptance,
	parseMinutes,
	sumFixtureBox,
} from '../scripts/audit_nbl_fixture_box_candidate.mjs';

const fixtureRows = [
	{ period: '1', team: { team_code: 'SYD' }, minutes: 50, field_goals_attempted: 20, free_throws_attempted: 7, offensive_rebounds: 5, turnovers: 2 },
	{ period: '2', team: { team_code: 'SYD' }, minutes: 50, field_goals_attempted: 19, free_throws_attempted: 3, offensive_rebounds: 2, turnovers: 2 },
	{ period: '0', team: { team_code: 'SYD' }, minutes: 200, field_goals_attempted: 73, free_throws_attempted: 23, offensive_rebounds: 9, turnovers: 7 },
	{ period: '1', team: { team_code: 'PER' }, minutes: 50, field_goals_attempted: 18, free_throws_attempted: 0, offensive_rebounds: 2, turnovers: 3 },
	{ period: '0', team: { team_code: 'PER' }, minutes: 200, field_goals_attempted: 81, free_throws_attempted: 16, offensive_rebounds: 20, turnovers: 11 },
];

test('the fixture box takes each team\'s latest cumulative row, not a sum of periods', () => {
	const totals = sumFixtureBox(fixtureRows);
	assert.deepEqual([...totals.keys()].sort(), ['PER', 'SYD']);
	assert.equal(totals.get('SYD').fga, 73);
	assert.equal(totals.get('SYD').minutes, 200);
	assert.equal(totals.get('SYD').possessions, 81.12);
	assert.equal(totals.get('PER').possessions, 79.04);
});

test('minutes parse from a number or a MM:SS string', () => {
	assert.equal(parseMinutes(200), 200);
	assert.equal(parseMinutes('03:18'), 3.3);
	assert.equal(parseMinutes(null), 0);
	assert.equal(parseMinutes('nonsense'), 0);
});

test('the fixture-box bar is the rejected rebuild\'s ±2.0 gate and a shortfall fails', () => {
	assert.equal(NBL_FIXTURE_BOX_ACCEPTANCE.maxMeanAbsoluteDifference, 2.0);
	const failing = evaluateFixtureBoxAcceptance({ mae: 2.167, withinOneShare: 0.2781 });
	assert.equal(failing.accepted, false);
	const passing = evaluateFixtureBoxAcceptance({ mae: 1.4, withinOneShare: 0.93 });
	assert.equal(passing.accepted, true);
});

test('the audit reads the clock the counting rule uses for its made-shot context', () => {
	// The audit and the gap split disagreed by ~1.1 possessions per team-game in
	// 2025 until this column travelled: without it the rule cannot tell that a
	// free throw belongs to the possession a made shot already closed, so it
	// counts one extra possession per and-one.
	assert.match(NBL_FIXTURE_BOX_EVENT_QUERY, /\bclock\b/);
	assert.match(NBL_FIXTURE_BOX_EVENT_QUERY, /\bperiod\b/);
});
