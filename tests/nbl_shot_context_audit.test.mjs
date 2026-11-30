import test from 'node:test';
import assert from 'node:assert/strict';
import { auditNblShotContextFeed } from '../scripts/audit_nbl_shot_context.mjs';

test('inventories shot coordinates, shooter, outcome, and optional context without filling gaps', () => {
	const report = auditNblShotContextFeed({ data: { play_by_play: [
		{ action_type: '2pt', sub_type: 'Layup', success: true, player: { id: 'p1' }, coordinates: { x: 12.5, y: 45 }, shot_clock: '8.1', distance: null, source_provider: 'synergy' },
		{ action_type: '3pt', success: false, personId: 'p2', coordinates: { x: 82, y: 90 }, defender_id: 'd1' },
		{ action_type: '3pt', success: true, player: null, coordinates: { x: 11 } },
		{ action_type: 'freeThrow', success: true, player: { id: 'p3' } },
	] } });

	assert.equal(report.shotAttempts, 3);
	assert.equal(report.coordinatePairs, 2);
	assert.equal(report.coordinatePartials, 1);
	assert.equal(report.coordinateMissing, 0);
	assert.equal(report.shooterAttributed, 2);
	assert.equal(report.outcomeAttributed, 3);
	assert.equal(report.shotClockAvailable, 1);
	assert.equal(report.distanceAvailable, 0);
	assert.equal(report.directDefenderAttribution, 1);
	assert.deepEqual(report.sourceProviders, { synergy: 1, missing: 2 });
	assert.deepEqual(report.twoPointSideCounts, [{ teamId: 'missing-team', period: 'missing-period', leftHalf: 1, rightHalf: 0 }]);
	assert.deepEqual(report.coordinateRange, { x: [11, 82], y: [45, 90] });
});

test('keeps absent shot coordinates and shooter identity unavailable', () => {
	const report = auditNblShotContextFeed({ play_by_play: [
		{ action_type: '2pt', coordinates: {}, player: null },
	] });
	assert.equal(report.coordinateMissing, 1);
	assert.equal(report.shooterAttributed, 0);
	assert.equal(report.coordinateRange, null);
});
