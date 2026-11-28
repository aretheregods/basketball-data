import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createManifest, verifyManifest } from '../scripts/source_capture_manifest.mjs';

async function withCapture(callback) {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'source-capture-manifest-'));
	const root = path.join(temporaryDirectory, 'capture');
	const manifestPath = path.join(temporaryDirectory, 'manifest.json');
	await mkdir(path.join(root, 'league', 'season'), { recursive: true });
	await writeFile(path.join(root, 'league', 'season', 'one.json'), '{"points":2}\n');
	await writeFile(path.join(root, 'league', 'season', 'two.json'), '{"points":0}\n');
	try {
		await callback({ temporaryDirectory, root, manifestPath });
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true });
	}
}

test('capture manifest is deterministic and verifies a closed directory', async () => {
	await withCapture(async ({ root, manifestPath }) => {
		const first = await createManifest(root, manifestPath);
		assert.deepEqual(await verifyManifest(root, manifestPath), {
			status: 'verified', fileCount: 2, totalBytes: first.totalBytes,
			manifestSha256: first.manifestSha256,
		});
		const serialized = await readFile(manifestPath, 'utf8');
		await rm(manifestPath);
		await createManifest(root, manifestPath);
		assert.equal(await readFile(manifestPath, 'utf8'), serialized);
	});
});

test('capture verifier rejects a modified file', async () => {
	await withCapture(async ({ root, manifestPath }) => {
		await createManifest(root, manifestPath);
		await writeFile(path.join(root, 'league', 'season', 'one.json'), 'changed');
		await assert.rejects(verifyManifest(root, manifestPath), /"mismatched"/);
	});
});

test('capture verifier rejects missing and extra files', async () => {
	await withCapture(async ({ root, manifestPath }) => {
		await createManifest(root, manifestPath);
		await rm(path.join(root, 'league', 'season', 'one.json'));
		await writeFile(path.join(root, 'league', 'season', 'extra.json'), 'extra');
		await assert.rejects(verifyManifest(root, manifestPath), (error) => {
			const diagnostic = JSON.parse(error.message);
			assert.deepEqual(diagnostic.missing, ['league/season/one.json']);
			assert.deepEqual(diagnostic.extra, ['league/season/extra.json']);
			return true;
		});
	});
});

test('manifest output cannot be written inside the capture root', async () => {
	await withCapture(async ({ root }) => {
		await assert.rejects(createManifest(root, path.join(root, 'manifest.json')), /outside the capture root/);
	});
});
