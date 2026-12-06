import test from 'node:test';
import assert from 'node:assert/strict';

import { POSSESSION_LEAGUES, resolvePositionalTeamId } from '../scripts/audit_possession_box_reference.mjs';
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

test('a positional team id resolves to its game side', () => {
	assert.equal(resolvePositionalTeamId('1', 'brisbane-bullets', 'illawarra-hawks'), 'brisbane-bullets');
	assert.equal(resolvePositionalTeamId('2', 'brisbane-bullets', 'illawarra-hawks'), 'illawarra-hawks');
	assert.equal(resolvePositionalTeamId('sydney-kings', 'brisbane-bullets', 'illawarra-hawks'), 'sydney-kings');
	assert.equal(resolvePositionalTeamId(null, 'brisbane-bullets', 'illawarra-hawks'), null);
});

test('the audit reuses the shipped bar instead of lowering it', () => {
	assert.equal(NBL_FIXTURE_BOX_ACCEPTANCE.maxMeanAbsoluteDifference, 2.0);
	assert.equal(NBL_FIXTURE_BOX_ACCEPTANCE.minWithinOneShare, 0.9);
	for (const league of POSSESSION_LEAGUES) {
		assert.equal(typeof league.database, 'string');
		assert.equal(league.database, league.database.toUpperCase());
	}
});
