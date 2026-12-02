process.env.NODE_ENV = 'test';

import test from 'node:test';
import assert from 'node:assert/strict';
import {
	normalizeAdvancedBoxScore,
	summarizeProviderRatings,
	toProviderMetricsRecord,
} from '../src/utils/providerNativeRatings.mjs';

/**
 * @description Builds a v3 advanced box score payload with camelCase keys.
 * @param {Record<string, unknown>} overrides - Per-side statistic overrides.
 * @returns {Record<string, unknown>} Provider payload.
 */
function v3Payload(overrides = {}) {
	const home = { possessions: 97, pace: 97.5, offensiveRating: 112.4, defensiveRating: 108.9, netRating: 3.5, ...overrides.home };
	const away = { possessions: 96, pace: 97.5, offensiveRating: 108.9, defensiveRating: 112.4, netRating: -3.5, ...overrides.away };
	return {
		boxScoreAdvanced: {
			gameId: '0022600055',
			homeTeam: { teamId: 1610612738, teamTricode: 'BOS', statistics: home },
			awayTeam: { teamId: 1610612756, teamTricode: 'PHX', statistics: away },
		},
	};
}

test('normalizeAdvancedBoxScore reads the v3 camelCase schema', () => {
	const capture = normalizeAdvancedBoxScore(v3Payload());
	assert.ok(capture);
	assert.equal(capture.gameId, '0022600055');
	assert.equal(capture.teams.length, 2);
	assert.equal(capture.teams[0].possessions.field, 'possessions');
	assert.equal(capture.teams[0].possessions.number, 97);
	assert.equal(capture.teams[1].offensiveRating.number, 108.9);
});

test('normalizeAdvancedBoxScore also accepts the legacy result-set spelling', () => {
	const capture = normalizeAdvancedBoxScore({
		boxScoreAdvanced: {
			homeTeam: { teamId: 1, statistics: { POSS: 88, PACE: 88.2, OFF_RATING: 101.1, DEF_RATING: 99.9, NET_RATING: 1.2 } },
			awayTeam: { teamId: 2, statistics: { POSS: 88, PACE: 88.2, OFF_RATING: 99.9, DEF_RATING: 101.1, NET_RATING: -1.2 } },
		},
	});
	assert.ok(capture);
	assert.equal(capture.teams[0].possessions.field, 'POSS');
	assert.equal(capture.teams[0].possessions.number, 88);
});

test('normalizeAdvancedBoxScore refuses an incomplete payload instead of inventing a row', () => {
	assert.equal(normalizeAdvancedBoxScore({}), null);
	assert.equal(normalizeAdvancedBoxScore({ boxScoreAdvanced: { homeTeam: { teamId: 1, statistics: {} } } }), null);
});

test('toProviderMetricsRecord keeps units, source and capture time with the numbers', () => {
	const capture = normalizeAdvancedBoxScore(v3Payload());
	assert.ok(capture);
	const record = JSON.parse(toProviderMetricsRecord(capture, { teamId: '1610612738' }, '2026-12-01T00:00:00.000Z'));
	assert.equal(record.source, '/stats/boxscoreadvancedv3');
	assert.equal(record.units, 'points per 100 possessions');
	assert.equal(record.possessions, 97);
	assert.equal(record.off_rating, 112.4);
	assert.equal(record.def_rating, 108.9);
	assert.equal(record.net_rating, 3.5);
	assert.equal(toProviderMetricsRecord(capture, { teamId: 'absent' }, '2026-12-01T00:00:00.000Z'), null);
});

test('summarizeProviderRatings reports team-specific possession on the sampled games', () => {
	const summary = summarizeProviderRatings(normalizeAdvancedBoxScore(v3Payload()), () => 100);
	assert.equal(summary.sharedPossession, false);
	assert.equal(summary.teamRows, 2);
});

test('summarizeProviderRatings reproduces its own denominator and net identity', () => {
	const capture = normalizeAdvancedBoxScore({
		boxScoreAdvanced: {
			homeTeam: { teamId: 1, statistics: { possessions: 100, pace: 100, offensiveRating: 112.5, defensiveRating: 100, netRating: 12.5 } },
			awayTeam: { teamId: 2, statistics: { possessions: 100, pace: 100, offensiveRating: 100, defensiveRating: 112.5, netRating: -12.5 } },
		},
	});
	const summary = summarizeProviderRatings(capture, (teamId) => (teamId === '1' ? 112.5 : 100));
	assert.equal(summary.sharedPossession, true);
	assert.equal(summary.teams[0].offensiveRatingResidual, 0);
	assert.equal(summary.teams[0].netRatingResidual, 0);
	assert.equal(summary.netRatingIdentities, 2);
	assert.equal(summary.maxOffensiveRatingResidual, 0);
});
