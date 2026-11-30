import assert from 'node:assert/strict';
import test from 'node:test';
import { countNbaPossessionStateRuns, estimateNbaBoxPossessions } from '../scripts/audit_nba_possession_state.mjs';

test('possession state runs ignore zero/null markers and reset at period boundaries', () => {
	const actions = [
		{ period: 1, possession: 0 },
		{ period: 1, possession: 10 },
		{ period: 1, possession: null },
		{ period: 1, possession: 10 },
		{ period: 1, possession: 20 },
		{ period: 1, possession: 0 },
		{ period: 1, possession: 20 },
		{ period: 2, possession: 20 },
	];
	assert.deepEqual(countNbaPossessionStateRuns(actions, '10', '20'), {
		counts: { 10: 1, 20: 2 }, total: 3, rowsWithPossessionState: 7, eventCount: 8,
	});
});

test('paired box formula calculates estimated possessions without rounding components', () => {
	const rows = [
		{ fga: 80, oreb: 10, tov: 12, fta: 20 },
		{ fga: 78, oreb: 9, tov: 13, fta: 18 },
	];
	assert.equal(estimateNbaBoxPossessions(rows), 180.72);
});
