import test from 'node:test';
import assert from 'node:assert/strict';
import { nblRosettaHeaders, validateNblRosettaCapture } from '../scripts/capture_nbl_missing_pbp.mjs';
import { assertNblCandidateGameAccepted } from '../scripts/verify_nbl_missing_pbp_candidate.mjs';

test('NBL Rosetta source capture uses the public-site browser origin context', () => {
	const headers = nblRosettaHeaders();
	assert.equal(headers.Origin, 'https://www.nbl.com.au');
	assert.equal(headers.Referer, 'https://www.nbl.com.au/');
});

test('NBL candidate gate rejects score, actor, or exact-five reconciliation failures', () => {
	const accepted = { gameId: 'O1', unresolvedActors: 0, unmappedTeamEvents: 0,
		scoreMatches: true, stintScoreMatches: true, durationMatches: true,
		exactFiveSeconds: 2400, expectedSeconds: 2400 };
	assert.doesNotThrow(() => assertNblCandidateGameAccepted(accepted));
	assert.throws(() => assertNblCandidateGameAccepted({ ...accepted, exactFiveSeconds: 2399 }), /rejected/);
	assert.throws(() => assertNblCandidateGameAccepted({ ...accepted, unresolvedActors: 1 }), /rejected/);
});

test('NBL exact-game capture requires matching ID, media, sides, scores, and event rows', () => {
	const schedule = {
		id: 'match-a', external_media_id: '123',
		home_team: { name: 'Home' }, away_team: { name: 'Away' },
		home_score: '115', away_score: '104',
	};
	const payload = { data: [{
		id: 'match-a', external_media_id: '123', home_team: { name: 'Home' }, away_team: { name: 'Away' },
		home_score: '115', away_score: '104', play_by_play: [{ action_id: 1 }],
	}] };
	assert.equal(validateNblRosettaCapture(schedule, payload).valid, true);
	const wrongGame = structuredClone(payload);
	wrongGame.data[0].id = 'other-game';
	assert.deepEqual(validateNblRosettaCapture(schedule, wrongGame).errors, ['Rosetta match ID mismatch']);
});
