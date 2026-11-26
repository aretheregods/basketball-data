import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { transformStage } from '../src/stages/2-transform.mjs';

test('European PBP transform ignores foreign competition IDs stored in a league folder', async () => {
	const root = path.resolve('data/raw/europe_pbp_test/pbp/euroleague/2099');
	const outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'europe-pbp-filter-'));
	try {
		await fs.rm(root, { recursive: true, force: true });
		await fs.mkdir(root, { recursive: true });
		const payload = { pbp: { Rows: [{ NUMBEROFPLAY: 1, PERIOD: 1, MARKERTIME: '09:45', PLAYTYPE: '2FGM', POINTS_A: 2, POINTS_B: 0 }] } };
		await fs.writeFile(path.join(root, 'E2099_1.json'), JSON.stringify(payload));
		await fs.writeFile(path.join(root, 'N2099_1.json'), JSON.stringify(payload));

		const transformed = await transformStage('europe_pbp_test', '2099', {
			type: 'pbp', competitions: 'euroleague', outputDirectory,
		});

		assert.equal(transformed.events.length, 1);
		assert.deepEqual([...new Set(transformed.events.map(event => event.game_id))], ['E2099_1']);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
		await fs.rm(outputDirectory, { recursive: true, force: true });
	}
});
