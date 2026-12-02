import test from 'node:test';
import assert from 'node:assert/strict';

import { validateSchema } from '../src/utils/schema_validator.mjs';

/**
 * @description Builds a day-feed row in the shape the official Club Cup API returns.
 * @param {number} matchTypeId - Official schedule match type.
 * @returns {Object} Raw row.
 */
function dayRow(matchTypeId) {
	return {
		scheduleId: 100105836,
		matchTypeId,
		status: 2,
		scheduleTime: '2026-02-06 19:35:00',
		homeTeamId: 1,
		visitingTeamId: 2,
		homeTeamName: '浙江',
		visitingTeamName: '山东',
	};
}

test('the Club Cup day schema accepts every match type the source serves', () => {
	// 14 is the group stage, 62 the cup games the main schedule also labels, and 15 the
	// knockout round; the knockout rows were missing from the enum and aborted the whole
	// CBA 2025 season harvest before any game could be extracted.
	for (const matchTypeId of [14, 15, 62]) {
		assert.doesNotThrow(() => validateSchema('cba/club_cup_schedule_day.json', [dayRow(matchTypeId)]), String(matchTypeId));
	}
});

test('the Club Cup day schema still rejects an unknown match type', () => {
	assert.throws(() => validateSchema('cba/club_cup_schedule_day.json', [dayRow(99)]));
});
