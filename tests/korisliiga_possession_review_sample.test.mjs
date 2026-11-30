import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildKorisliigaPossessionReviewSample } from '../scripts/build_korisliiga_possession_review_sample.mjs';

test('builds hash-backed Korisliiga possession review cases with unlabeled reviewer fields', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'korisliiga-possession-review-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const events = [
		{ eventId: 'made', eventType: '2pt', entityId: 'home', personId: 'p1', personName: 'Shooter', clock: 'PT9M0S', success: true },
		{ eventId: 'miss-ft', eventType: 'freeThrow', eventSubType: '1Of1', entityId: 'home', personId: 'p1', clock: 'PT9M0S', success: false },
		{ eventId: 'dreb', eventType: 'rebound', eventSubType: 'defensive', entityId: 'away', personId: 'p2', clock: 'PT9M0S' },
		{ eventId: 'to', eventType: 'turnover', entityId: 'away', personId: 'p3', clock: 'PT8M0S' },
	];
	fs.writeFileSync(path.join(root, 'sample-pbp.json'), JSON.stringify({
		data: {
			sub: 'pbp',
			banner: { fixture: { id: 'fixture-1', competitors: [{ entityId: 'home', isHome: true, name: 'Home' }, { entityId: 'away', isHome: false, name: 'Away' }] } },
			periodData: [{ periodId: 1, events }],
		},
	}));
	const sample = await buildKorisliigaPossessionReviewSample({ captureRoot: root, perCategory: 2 });
	assert.ok(sample.cases.some((row) => row.category === 'missed_one_shot_free_throw'));
	assert.ok(sample.cases.some((row) => row.category === 'defensive_rebound'));
	assert.ok(sample.cases.some((row) => row.category === 'turnover'));
	assert.ok(sample.cases.every((row) => /^[a-f0-9]{64}$/.test(row.immutablePayloadSha256)));
	assert.ok(sample.cases.every((row) => row.context.length > 0));
	assert.ok(sample.cases.every((row) => row.reviewer.possessionTeamId === null));
	assert.deepEqual(sample.cases, (await buildKorisliigaPossessionReviewSample({ captureRoot: root, perCategory: 2 })).cases);
});

test('rejects a non-positive Korisliiga review sample size', async () => {
	await assert.rejects(buildKorisliigaPossessionReviewSample({ captureRoot: 'unused', perCategory: 0 }), /positive integer/);
});
