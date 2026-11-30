import assert from 'node:assert/strict';
import test from 'node:test';
import { comparePlayerBoxRows } from '../scripts/audit_europe_player_box_reconciliation.mjs';

test('European player box reconciliation reports zero-fill mismatches and preserves missing values', () => {
	const result = comparePlayerBoxRows([
		{ game_id: 'E2026_1', team_abbreviation: 'RED', player_name: 'JONES, CHRIS', pts: 15, fgm: 6, fga: 8, fg3m: 1, fg3a: 2, ftm: 2, fta: 2 },
	], [
		{ game_id: 'E2026_1', team_abbreviation: 'red', player_name: 'JONES, CHRIS', pts: 15, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 2, fta: 2 },
	]);
	assert.equal(result.matchedRows, 1);
	assert.equal(result.rowsWithAnyMismatch, 1);
	assert.equal(result.fields.pts.equal, 1);
	assert.equal(result.fields.fga.different, 1);
	assert.equal(result.fields.fg3m.different, 1);
	assert.equal(result.fields.fta.equal, 1);
});

test('European player box reconciliation does not treat a missing input as zero', () => {
	const result = comparePlayerBoxRows([
		{ game_id: 'U2026_1', team_abbreviation: 'BGS', player_name: 'AUDIGE, CHASE', pts: 10, fgm: 4, fga: 9 },
	], [
		{ game_id: 'U2026_1', team_abbreviation: 'BGS', player_name: 'AUDIGE, CHASE', pts: 10, fgm: 4, fga: null },
	]);
	assert.equal(result.fields.fga.databaseMissing, 1);
	assert.equal(result.fields.fga.different, 0);
});
