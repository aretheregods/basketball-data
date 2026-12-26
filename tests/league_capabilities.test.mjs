import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
	LEAGUE_CAPABILITY_CONTRACT,
	PBP_DEPTHS,
	PROVIDER_STATES,
	VALIDATION_STATES,
	buildCapabilityReport,
	verifyContract,
} from '../src/audit/league_capabilities.mjs';
import { SUPPORTED_LEAGUES } from '../scripts/audit_league_readiness.mjs';

/**
 * @description Builds a readiness measurement shaped like `summarizeAllLeagues()` output.
 * @param {string} league - League code.
 * @param {Object} [overrides] - Fields to override.
 * @returns {Object} Measurement.
 */
function measurement(league, overrides = {}) {
	return {
		league,
		emptyCatalog: false,
		usableSeasons: 2,
		finalGames: 300,
		provider: { teamRows: 600, rowsWithMetrics: 600, seasonsWithMetrics: 2 },
		playByPlay: { games: 300, events: 1000, stints: 100, finalGamesWithEvents: 300 },
		readiness: { boxModel: true, providerSeries: true, playByPlay: true },
		...overrides,
	};
}

describe('league capability contract', () => {
	it('covers exactly the eight supported leagues, once each', () => {
		const contracted = LEAGUE_CAPABILITY_CONTRACT.map((entry) => entry.league).sort();
		const supported = SUPPORTED_LEAGUES.map((entry) => entry.code).sort();
		assert.deepEqual(contracted, supported);
		assert.equal(new Set(contracted).size, contracted.length);
	});

	it('uses only declared vocabulary for every claim', () => {
		for (const claim of LEAGUE_CAPABILITY_CONTRACT) {
			assert.ok(PROVIDER_STATES.includes(claim.providerSeries), claim.league);
			assert.ok(VALIDATION_STATES.includes(claim.validation), claim.league);
			assert.ok(PBP_DEPTHS.includes(claim.playByPlayDepth), claim.league);
			assert.equal(claim.modelRatingSource, 'box-derived', claim.league);
			assert.ok(claim.reason.length > 20, claim.league);
		}
	});

	it('holds when the catalog supports every claim', () => {
		const measurements = LEAGUE_CAPABILITY_CONTRACT.map((claim) => measurement(claim.league));
		assert.deepEqual(verifyContract(LEAGUE_CAPABILITY_CONTRACT, measurements), []);
	});

	it('flags a measured claim whose second season disappeared', () => {
		const measurements = LEAGUE_CAPABILITY_CONTRACT.map((claim) =>
			claim.validation === 'measured'
				? measurement(claim.league, { usableSeasons: 1 })
				: measurement(claim.league),
		);
		const violations = verifyContract(LEAGUE_CAPABILITY_CONTRACT, measurements);
		assert.ok(violations.length > 0);
		assert.ok(violations.every((entry) => /measured two-season validation/.test(entry.violation)));
	});

	it('flags full play-by-play coverage that is no longer full', () => {
		const measurements = LEAGUE_CAPABILITY_CONTRACT.map((claim) =>
			measurement(claim.league, {
				playByPlay: { games: 10, events: 10, stints: 0, finalGamesWithEvents: 10 },
				readiness: { boxModel: true, providerSeries: true, playByPlay: false },
			}),
		);
		const violations = verifyContract(LEAGUE_CAPABILITY_CONTRACT, measurements);
		assert.ok(violations.some((entry) => entry.league === 'nba' && /full play-by-play/.test(entry.violation)));
		// A league that only claims partial depth is unaffected by partial coverage.
		assert.ok(!violations.some((entry) => entry.league === 'wnba'));
	});

	it('flags a missing measurement and an empty catalog behind a real claim', () => {
		const partial = LEAGUE_CAPABILITY_CONTRACT
			.filter((entry) => entry.league !== 'cba')
			.map((entry) =>
				entry.league === 'nba'
					? measurement('nba', { emptyCatalog: true })
					: measurement(entry.league),
			);
		const violations = verifyContract(LEAGUE_CAPABILITY_CONTRACT, partial);
		assert.ok(violations.some((entry) => entry.league === 'cba' && /no readiness measurement/.test(entry.violation)));
		assert.ok(violations.some((entry) => entry.league === 'nba' && /catalog is empty/.test(entry.violation)));
	});

	it('reports the contract and the measurements side by side', () => {
		const measurements = LEAGUE_CAPABILITY_CONTRACT.map((claim) => measurement(claim.league));
		const report = buildCapabilityReport(LEAGUE_CAPABILITY_CONTRACT, measurements, '2026-12-02');
		assert.equal(report.contractHolds, true);
		assert.equal(report.leagues.length, 8);
		assert.equal(report.leagues[0].measured.usableSeasons, 2);
		assert.equal(report.auditVersion, 'league-capability-contract-v1');
	});
});
