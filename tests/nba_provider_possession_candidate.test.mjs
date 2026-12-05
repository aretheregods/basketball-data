import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	NBA_POSSESSION_ACCEPTANCE,
	estimateTeamBoxPossessions,
	evaluateAcceptance,
	loadProviderPossessions,
	summarise,
} from '../scripts/audit_nba_provider_possession_candidate.mjs';

test('the declared bar is the repository count gate plus a tail guard', () => {
	// Pinned so loosening the bar after a measurement is a failing change, not an
	// edit nobody notices. The 2.0 is `INFERRED_MAX_COUNT_DIFFERENCE` from
	// `src/core/possession_boundaries.py`, not a number fitted to this series.
	assert.deepEqual(NBA_POSSESSION_ACCEPTANCE, {
		maxMeanAbsoluteDifference: 2.0,
		minWithinOneShare: 0.9,
		beatBoxFormula: true,
		declaredAt: '2026-12-05',
	});
});

test('acceptance passes only when every criterion passes', () => {
	const candidate = { count: 100, mae: 0.5, within1: 95 };
	const verdict = evaluateAcceptance(candidate, { mae: 2 });
	assert.equal(verdict.accepted, true);
	assert.equal(verdict.reason, null);

	const tooImprecise = evaluateAcceptance({ count: 100, mae: 2.5, within1: 95 }, { mae: 2 });
	assert.equal(tooImprecise.accepted, false);
	assert.match(String(tooImprecise.reason), /meanAbsoluteDifference/);

	const heavyTail = evaluateAcceptance({ count: 100, mae: 0.5, within1: 89 }, { mae: 2 });
	assert.equal(heavyTail.accepted, false);
	assert.match(String(heavyTail.reason), /withinOnePossessionShare/);

	const notBetterThanBox = evaluateAcceptance({ count: 100, mae: 2, within1: 95 }, { mae: 2 });
	assert.equal(notBetterThanBox.accepted, false);
	assert.match(String(notBetterThanBox.reason), /beatBoxFormula/);
});

test('acceptance is exactly at the bar, not only inside it', () => {
	assert.equal(evaluateAcceptance({ count: 100, mae: 2, within1: 90 }, { mae: 2.5 }).accepted, true);
	assert.equal(evaluateAcceptance({ count: 100, mae: 2.001, within1: 90 }, { mae: 2.5 }).accepted, false);
});

test('summarise reports zeros for no paired differences', () => {
	assert.deepEqual(summarise([]), {
		count: 0, meanBias: 0, mae: 0, rmse: 0, within1: 0, within2: 0, within3: 0, maxAbsolute: 0,
	});
});

test('summarise scores signed bias, absolute error and thresholds', () => {
	const summary = summarise([1, -1, 2, 0]);
	assert.equal(summary.count, 4);
	assert.equal(summary.meanBias, 0.5);
	assert.equal(summary.mae, 1);
	assert.equal(summary.rmse, 1.225);
	assert.equal(summary.within1, 3);
	assert.equal(summary.within2, 4);
	assert.equal(summary.maxAbsolute, 2);
});

test('box possessions use the documented formula and refuse a missing count', () => {
	assert.equal(estimateTeamBoxPossessions({ fga: 80, oreb: 10, tov: 12, fta: 20 }), 90.8);
	assert.equal(estimateTeamBoxPossessions({ fga: 80, oreb: null, tov: 12, fta: 20 }), null);
});

test('provider capture loading keeps complete rows and skips unusable files', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nba-provider-possessions-'));
	try {
		await fs.writeFile(path.join(directory, 'complete.json'), JSON.stringify({
			boxScoreAdvanced: {
				gameId: '0012500001',
				homeTeam: { statistics: { possessions: 101 } },
				awayTeam: { statistics: { possessions: 103 } },
			},
		}));
		await fs.writeFile(path.join(directory, 'missing-away.json'), JSON.stringify({
			boxScoreAdvanced: {
				gameId: '0012500002',
				homeTeam: { statistics: { possessions: 98 } },
				awayTeam: { statistics: {} },
			},
		}));
		await fs.writeFile(path.join(directory, 'malformed.json'), '{not json');
		const loaded = await loadProviderPossessions(directory);
		assert.equal(loaded.available, 1);
		assert.equal(loaded.unavailable, 2);
		assert.deepEqual(loaded.byGame.get('0012500001'), { home: 101, away: 103 });
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});
