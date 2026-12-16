import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { assertSlugsMatchSeason, extractSlugSeason } from '../src/stages/1-extract.mjs';

describe('extractSlugSeason', () => {
	it('reads the season stamped into each league slug vocabulary', () => {
		assert.equal(extractSlugSeason('CBA2026_100110655'), 2026);
		assert.equal(extractSlugSeason('BLEAGUE2026_506379'), 2026);
		assert.equal(extractSlugSeason('O2026_0520ef22-8988-11f1-8005-370d6596893a'), 2026);
		assert.equal(extractSlugSeason('matchup-N2024_7161'), 2024);
		assert.equal(extractSlugSeason('matchup-E2025_3'), 2025);
		assert.equal(extractSlugSeason('matchup-U2025_12'), 2025);
		assert.equal(
			extractSlugSeason('tampereen-pyrinto-vs-kataja-basket-F2026_431de40c-bebb-5f53-813d-66c80842ff20'),
			2026
		);
	});

	it('returns null for slugs without a four-digit season token', () => {
		// NBA and WNBA ids embed a two-digit season and must not be guessed at.
		assert.equal(extractSlugSeason('0012600001'), null);
		assert.equal(extractSlugSeason('1012600001'), null);
		assert.equal(extractSlugSeason('sac-vs-mem-0022200547'), null);
		assert.equal(extractSlugSeason('was-vs-mil-0022000548'), null);
		assert.equal(extractSlugSeason(''), null);
		assert.equal(extractSlugSeason(null), null);
	});
});

describe('assertSlugsMatchSeason', () => {
	it('accepts a harvest that matches the requested season', () => {
		const summary = assertSlugsMatchSeason(
			['matchup-E2025_1', 'matchup-E2025_2', 'matchup-E2025_3'],
			'2025',
			'europe'
		);
		assert.deepEqual(summary, { checked: 3, skipped: 0 });
	});

	it('rejects the spillover season the provider returned instead', () => {
		assert.throws(
			() => assertSlugsMatchSeason(['BLEAGUE2026_506379', 'BLEAGUE2026_506380'], '2025', 'bleague'),
			/Season mismatch for BLEAGUE - 2025: 2\/2 harvested games belong to another season/
		);
	});

	it('names the offending games so the spillover can be quarantined', () => {
		assert.throws(
			() => assertSlugsMatchSeason(['matchup-N2026_10569', 'matchup-N2025_10570'], 2025, 'bnxt'),
			/matchup-N2026_10569 \(season 2026\)/
		);
	});

	it('counts slug vocabularies it cannot assert rather than failing them', () => {
		const summary = assertSlugsMatchSeason(['0012600001', 'CBA2026_1'], 2026, 'nba');
		assert.deepEqual(summary, { checked: 1, skipped: 1 });
	});

	it('returns nothing to check for an empty or non-numeric request', () => {
		assert.deepEqual(assertSlugsMatchSeason([], '2025', 'nba'), { checked: 0, skipped: 0 });
		assert.deepEqual(assertSlugsMatchSeason(['CBA2026_1'], 'unknown', 'cba'), { checked: 0, skipped: 1 });
	});
});
