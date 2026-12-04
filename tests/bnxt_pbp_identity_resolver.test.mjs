import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveBnxtPbpIdentities } from '../src/scrapers/europe/pbp/BnxtPbpIdentityResolver.mjs';

test('BNXT resolver maps unique same-team aliases to canonical box IDs in events and lineups', () => {
	const roster = [
		{ game_id: 'N1', team_id: 'home', player_id: 'dylan-arnett', player_name: 'Dylan James Arnett' },
		{ game_id: 'N1', team_id: 'home', player_id: 'jacquez-yow', player_name: 'Jacquez Ramello Yow' },
		{ game_id: 'N1', team_id: 'away', player_id: 'amin-adamu', player_name: 'Amin Adamu' },
	];
	const events = [
		{ team_id: 'home', player_id: 'D. Arnett', secondary_player_id: null },
		{ team_id: 'away', player_id: 'A. Adamu', secondary_player_id: null },
	];
	const stints = [{ home_lineup_hash: JSON.stringify(['D. Arnett', 'J. Yow']), away_lineup_hash: JSON.stringify(['A. Adamu']) }];
	const result = resolveBnxtPbpIdentities('N1', events, stints, roster, { homeTeamId: 'home', awayTeamId: 'away' });
	assert.deepEqual(result.events.map((event) => event.player_id), ['dylan-arnett', 'amin-adamu']);
	assert.deepEqual(JSON.parse(result.stints[0].home_lineup_hash), ['dylan-arnett', 'jacquez-yow']);
	assert.deepEqual(JSON.parse(result.stints[0].away_lineup_hash), ['amin-adamu']);
});

test('BNXT resolver falls back to a unique surname when the provider initial abbreviates a middle name', () => {
	const roster = [
		{ team_id: 'home', player_id: 'calvashawn-darthard', player_name: 'Calvashawn Letre Darthard' },
		{ team_id: 'home', player_id: 'john-yow', player_name: 'John Yow' },
		{ team_id: 'home', player_id: 'jacquez-yow', player_name: 'Jacquez Yow' },
	];
	const result = resolveBnxtPbpIdentities('N1', [
		{ team_id: 'home', player_id: 'L. Darthard', secondary_player_id: null },
		{ team_id: 'home', player_id: 'X. Yow', secondary_player_id: null },
	], [{ home_lineup_hash: JSON.stringify(['L. Darthard', 'J. Yow']), away_lineup_hash: '[]' }], roster,
	{ homeTeamId: 'home', awayTeamId: 'home' });
	assert.deepEqual(result.events.map((event) => event.player_id), ['calvashawn-darthard', null]);
	assert.equal(result.summary.surname, 2);
	assert.equal(result.summary.ambiguous, 2);
	assert.equal(result.stints[0].home_lineup_hash, '[]');
});

test('BNXT resolver nulls ambiguous or unmatched actors and quarantines affected lineup sides', () => {
	const roster = [
		{ team_id: 'home', player_id: 'john-yow', player_name: 'John Yow' },
		{ team_id: 'home', player_id: 'jacquez-yow', player_name: 'Jacquez Yow' },
		{ team_id: 'away', player_id: 'amin-adamu', player_name: 'Amin Adamu' },
	];
	const result = resolveBnxtPbpIdentities('N1', [
		{ team_id: 'home', player_id: 'J. Yow', secondary_player_id: null },
		{ team_id: 'away', player_id: 'X. Unknown', secondary_player_id: null },
	], [{ home_lineup_hash: JSON.stringify(['J. Yow']), away_lineup_hash: JSON.stringify(['A. Adamu']) }], roster,
	{ homeTeamId: 'home', awayTeamId: 'away' });
	assert.deepEqual(result.events.map((event) => event.player_id), [null, null]);
	assert.equal(result.stints[0].home_lineup_hash, '[]');
	assert.deepEqual(JSON.parse(result.stints[0].away_lineup_hash), ['amin-adamu']);
	assert.equal(result.summary.ambiguous, 2);
	assert.equal(result.summary.unmatched, 1);
	assert.equal(result.summary.quarantinedLineupSides, 1);
});
