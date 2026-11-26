import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveLeagueForCompetition } from '../src/db/europe_league_registry.mjs';

test('unknown competitions retain their key and empty source identities do not default to EuroLeague', () => {
	assert.equal(resolveLeagueForCompetition('eurocup'), 'eurocup');
	assert.equal(resolveLeagueForCompetition('new_competition'), 'new_competition');
	assert.equal(resolveLeagueForCompetition(''), '');
	assert.equal(resolveLeagueForCompetition('   '), '');
	assert.equal(resolveLeagueForCompetition(undefined), '');
});
