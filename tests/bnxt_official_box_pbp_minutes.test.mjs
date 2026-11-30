import test from 'node:test';
import assert from 'node:assert/strict';
import { compareOfficialBoxStats, parseBnxtMinuteSeconds, reconcileBnxtMinutes } from '../scripts/audit_bnxt_boxscore_pbp_minutes.mjs';
import { assertBnxtCandidateAccepted } from '../scripts/verify_bnxt_official_candidate.mjs';

test('BNXT minute parsing preserves source seconds and numeric whole minutes', () => {
	assert.equal(parseBnxtMinuteSeconds('19:57'), 1197);
	assert.equal(parseBnxtMinuteSeconds(20), 1200);
	assert.equal(parseBnxtMinuteSeconds(null), null);
});

test('BNXT official full names reconcile with abbreviated FIBA PBP aliases without guessing', () => {
	const rows = reconcileBnxtMinutes({
		officialPlayers: [{ player: { id: 5727, first_name: 'Liam', last_name: 'Van Holsbeek' }, minute: 1 }],
		localPlayers: [{ playerName: 'Lander Sidorski', statistics: { min: '0:00' } }],
		fibaRoster: [{ name: 'L. Van Holsbeek', firstName: 'Liam', familyName: 'Van Holsbeek', sMinutes: '1:13', pno: 16, shirtNumber: '12' }],
	});
	assert.equal(rows.length, 1);
	assert.equal(rows[0].officialPlayerId, 5727);
	assert.equal(rows[0].localMatchCount, 0);
	assert.equal(rows[0].missingFromLocalBox, true);
	assert.equal(rows[0].fibaMatchCount, 1);
	assert.equal(rows[0].officialMinusFibaSeconds, -13);
	assert.equal(rows[0].fibaPlayerNumber, 16);
});

test('BNXT minute audit reports local mismatch separately from official PBP agreement', () => {
	const [row] = reconcileBnxtMinutes({
		officialPlayers: [{ player: { id: 4592, first_name: 'Guillaume', last_name: 'De Mol' }, minute: 20 }],
		localPlayers: [{ playerName: 'Guillaume De Mol', statistics: { min: '21:00' } }],
		fibaRoster: [{ name: 'G. De Mol', firstName: 'Guillaume', familyName: 'De Mol', sMinutes: '19:57' }],
	});
	assert.equal(row.officialMinusLocalSeconds, -60);
	assert.equal(row.officialMinusFibaSeconds, 3);
});

test('BNXT official full roster distinguishes zero-minute teammate from a missing player', () => {
	const rows = reconcileBnxtMinutes({
		officialPlayers: [
			{ player: { id: 5727, first_name: 'Liam', last_name: 'Van Holsbeek' }, minute: 1 },
			{ player: { id: 5511, first_name: 'Lander', last_name: 'Sidorski' }, minute: 0 },
		],
		localPlayers: [{ playerName: 'Lander Sidorski', statistics: { min: '0:00' } }],
		fibaRoster: [],
	});
	assert.deepEqual(rows.map((row) => [row.playerName, row.missingFromLocalBox]), [
		['Liam Van Holsbeek', true], ['Lander Sidorski', false],
	]);
});

test('BNXT official field-goal counts reconcile to the normalized box schema', () => {
	const result = compareOfficialBoxStats([{
		player: { first_name: 'Alex', last_name: 'Hunter' }, points: 14,
		two_point_made: 2, two_point_all: 5, three_point_made: 3, three_point_all: 7,
		free_throw_made: 1, free_throw_all: 1, offensive_rebound: 0, defensive_rebound: 3,
		total_rebound: 3, assist: 6, steal: 2, block: 0, turnover: 3, foul: 3, plusminus: 14,
	}], [{ playerName: 'Alex Hunter', statistics: {
		pts: 14, fgm: 5, fga: 12, fg3m: 3, fg3a: 7, ftm: 1, fta: 1, oreb: 0,
		dreb: 3, reb: 3, ast: 6, stl: 2, blk: 0, tov: 3, pf: 3, plus_minus: 14,
	} }]);
	assert.equal(result.statFieldComparisons, 16);
	assert.deepEqual(result.statMismatches, []);
});

test('BNXT official candidate gate rejects unresolved actors or incomplete exact-five exposure', () => {
	assert.throws(() => assertBnxtCandidateAccepted({ games: [{
		gameId: 'N1', homeScoreMatches: true, awayScoreMatches: true,
		homeTeamTotalMatchesCatalog: true, awayTeamTotalMatchesCatalog: true,
		playerStatMismatches: [], identitySummary: { ambiguous: 0, unmatched: 1, quarantinedLineupSides: 0 },
		exactFiveSeconds: 2399, totalStintSeconds: 2400,
	}] }), /acceptance failed/);
});
