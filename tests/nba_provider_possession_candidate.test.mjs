import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	estimateTeamBoxPossessions,
	loadProviderPossessions,
	summarise,
} from '../scripts/audit_nba_provider_possession_candidate.mjs';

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
