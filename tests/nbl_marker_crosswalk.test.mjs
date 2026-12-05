import test from 'node:test';
import assert from 'node:assert/strict';

import {
	NBL_MARKER_ACCEPTANCE,
	countMarkers,
	evaluateMarkerAcceptance,
	summarise,
} from '../scripts/audit_nbl_marker_crosswalk.mjs';
import { crosswalkProviderEvent, PROVIDER_MARKER_CODES } from '../src/utils/provider_event_codes.mjs';

const teams = { homeTeamId: 'HOME', awayTeamId: 'AWAY' };

test('the crosswalk carries NBL possession markers as their own class, not as an event', () => {
	const result = crosswalkProviderEvent({ event_type: 'possession', team_id: 'HOME' }, 'nbl');
	assert.equal(result.numericCode, PROVIDER_MARKER_CODES.POSSESSION_MARKER);
	assert.equal(result.event.event_type, '11');
	assert.equal(result.event.team_id, 'HOME');
});

test('countMarkers counts each side and reports a marker without a team rather than assigning one', () => {
	const counts = countMarkers([
		{ event_type: '11', team_id: 'HOME' },
		{ event_type: '11', team_id: 'AWAY' },
		{ event_type: '11', team_id: null },
		{ event_type: '1', team_id: 'HOME' },
	], teams);
	assert.deepEqual(counts, { home: 1, away: 1, unattributed: 1, rows: 3 });
});

test('the marker bar is the rejected rebuild\'s own ±2.0 gate and a one-sided shortfall fails', () => {
	assert.equal(NBL_MARKER_ACCEPTANCE.maxMeanAbsoluteDifference, 2.0);
	assert.equal(NBL_MARKER_ACCEPTANCE.minWithinOneShare, 0.9);
	const shortfall = summarise([
		{ left: 40, right: 73 },
		{ left: 41, right: 74 },
	]);
	assert.ok(shortfall.mae > 2);
	assert.equal(evaluateMarkerAcceptance(shortfall).accepted, false);
	const pass = summarise([{ left: 73, right: 74 }, { left: 70, right: 70 }]);
	assert.equal(evaluateMarkerAcceptance(pass).accepted, true);
});
