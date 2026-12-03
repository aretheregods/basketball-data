import assert from 'node:assert/strict';
import test from 'node:test';

import { findYearShiftedDuplicates, scheduleYear } from '../scripts/audit_schedule_year_shift.mjs';

test('a schedule key carrying two dates one year apart is reported as a shift', () => {
	const schedules = [
		{
			season: '2025',
			rows: [
				{ scheduleKey: '506381', gameDate: '2026-09-01', gameState: 'final', homeScore: 84, awayScore: 73 },
			],
		},
		{
			season: '2026',
			rows: [
				{ scheduleKey: '506381', gameDate: '2027-09-01', gameState: 'final', homeScore: 84, awayScore: 73 },
			],
		},
	];
	const conflicts = findYearShiftedDuplicates(schedules);

	assert.equal(conflicts.length, 1);
	assert.deepEqual(conflicts[0].years, [2026, 2027]);
	assert.equal(conflicts[0].correctYear, 2026);
	assert.equal(conflicts[0].shiftedYear, 2027);
	assert.equal(conflicts[0].observations.length, 2);
});

test('a key repeated inside the same season year is not a year shift', () => {
	const schedules = [
		{ season: '2025', rows: [{ scheduleKey: '1', gameDate: '2026-01-01' }] },
		{ season: '2026', rows: [{ scheduleKey: '1', gameDate: '2026-02-01' }] },
	];
	assert.deepEqual(findYearShiftedDuplicates(schedules), []);
});

test('keys unique to one season are not reported', () => {
	const schedules = [
		{ season: '2026', rows: [{ scheduleKey: '9', gameDate: '2026-10-01', gameState: 'final' }] },
		{ season: '2026', rows: [{ scheduleKey: '8', gameDate: '2027-10-01' }] },
	];
	assert.deepEqual(findYearShiftedDuplicates(schedules), []);
});

test('a row without a usable date is skipped rather than counted as a year', () => {
	assert.equal(scheduleYear({ gameDate: null }), null);
	assert.equal(scheduleYear({ scheduledStart: 'not-a-date' }), null);
	assert.equal(scheduleYear({ gameDate: '2027-09-01T05:00:00.000Z' }), 2027);
});
