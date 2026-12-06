import test from 'node:test';
import assert from 'node:assert/strict';

import { POSSESSION_LEAGUES } from '../scripts/audit_possession_box_reference.mjs';
import { NBL_FIXTURE_BOX_ACCEPTANCE } from '../scripts/audit_nbl_fixture_box_candidate.mjs';

test('the box-reference audit covers every captured league', () => {
	assert.deepEqual(
		POSSESSION_LEAGUES.map((league) => league.label),
		['NBA', 'WNBA', 'B.League', 'NBL', 'EuroLeague', 'EuroCup', 'BNXT', 'Korisliiga', 'CBA'],
	);
	assert.deepEqual(
		POSSESSION_LEAGUES.map((league) => league.catalog),
		['nba', 'wnba', 'bleague', 'nbl', 'euroleague', 'eurocup', 'bnxt', 'korisliiga', 'cba'],
	);
});

test('the audit reuses the shipped bar instead of lowering it', () => {
	assert.equal(NBL_FIXTURE_BOX_ACCEPTANCE.maxMeanAbsoluteDifference, 2.0);
	assert.equal(NBL_FIXTURE_BOX_ACCEPTANCE.minWithinOneShare, 0.9);
	for (const league of POSSESSION_LEAGUES) {
		assert.equal(typeof league.database, 'string');
		assert.equal(league.database, league.database.toUpperCase());
	}
});
