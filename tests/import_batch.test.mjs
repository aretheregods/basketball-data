import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildImportBatch } from '../src/stages/import-batch.mjs';
import { validateImportChunkV1, validateImportManifestV1 } from '../../cloudflare/packages/contracts/src/import.ts';

const input = {
	leagueId: 'nba',
	season: '2026',
	sourceVersion: 'source-revision-1',
	transformVersion: 'stage2-v1',
	target: { service: 'nba', databaseName: 'sports-data-nba' },
	maxRows: 2,
	groups: {
		competitions: [{ id: 'nba', name: 'NBA', type: 'league' }],
		teams: [
			{ id: '1610612755', canonical_name: 'Philadelphia 76ers' },
			{ id: '1610612748', canonical_name: 'Miami Heat' },
			{ id: '1610612766', canonical_name: 'Charlotte Hornets' },
		],
		games: [{ id: '0022600055', competition_id: 'nba', home_team_id: '1610612755', away_team_id: '1610612748' }],
		team_game_stats: [{ game_id: '0022600055', team_id: '1610612755', pts: 100 }],
		player_game_stats: [],
	},
};

test('chunks ETL rows deterministically and validates identities, hashes, row counts, and paths', () => {
	const first = buildImportBatch(input);
	const replay = buildImportBatch(input);
	assert.equal(first.manifest.idempotencyKey, replay.manifest.idempotencyKey);
	assert.equal(first.manifest.importId, replay.manifest.importId);
	assert.equal(first.manifest.transformVersion, 'stage2-v1');
	assert.deepEqual(first.manifest.chunks.map((chunk) => chunk.sha256), replay.manifest.chunks.map((chunk) => chunk.sha256));
	const localSyncFlag = buildImportBatch({ ...input, groups: { teams: input.groups.teams.map((team) => ({ ...team, synced: 0 })) } });
	const noSyncFlag = buildImportBatch({ ...input, groups: { teams: input.groups.teams } });
	assert.equal(localSyncFlag.manifest.idempotencyKey, noSyncFlag.manifest.idempotencyKey);
	const changedTransform = buildImportBatch({ ...input, transformVersion: 'stage2-v2' });
	assert.notEqual(first.manifest.idempotencyKey, changedTransform.manifest.idempotencyKey);
	assert.deepEqual(validateImportManifestV1(first.manifest), []);
	assert.ok(first.manifest.chunks.length > 3);
	for (const file of first.chunks) {
		const descriptor = first.manifest.chunks.find((chunk) => chunk.file === file.file);
		assert.ok(descriptor);
		assert.equal(createHash('sha256').update(file.content).digest('hex'), descriptor.sha256);
		assert.equal(Buffer.byteLength(file.content), descriptor.byteLength);
		const chunk = JSON.parse(file.content);
		assert.deepEqual(validateImportChunkV1(chunk, first.manifest, descriptor), []);
		assert.ok(chunk.rows.every((row) => row.rowKey && row.identities.length > 0));
	}
	assert.equal(first.manifest.counts.teams, 3);
	assert.equal(first.manifest.counts.games, 1);
	assert.deepEqual(first.manifest.chunkPolicy, { maxRows: 2, maxBytes: 1_000_000 });
});

test('full snapshots are explicit in manifest identity and require team and player stat chunks', () => {
	const groups = {
		...input.groups,
		player_game_stats: [{ game_id: '0022600055', player_id: 200, player_name: 'Fixture Player', normalized_name: 'fixtureplayer', team_id: 1610612755 }],
	};
	const snapshot = buildImportBatch({ ...input, groups, snapshotMode: 'complete' });
	assert.deepEqual(snapshot.manifest.snapshot, { mode: 'complete' });
	assert.notEqual(snapshot.manifest.idempotencyKey, buildImportBatch({ ...input, groups }).manifest.idempotencyKey);
	assert.deepEqual(validateImportManifestV1(snapshot.manifest), []);
	const incomplete = structuredClone(snapshot.manifest);
	incomplete.chunks = incomplete.chunks.filter((chunk) => chunk.recordType !== 'player_game_stats');
	assert.ok(validateImportManifestV1(incomplete).some((issue) => issue.path === 'snapshot'));
});

test('rejects duplicate stable ETL row identities before writing chunks', () => {
	assert.throws(() => buildImportBatch({
		...input,
		groups: { teams: [input.groups.teams[0], input.groups.teams[0]] },
	}), /Duplicate stable row key/);
});

test('preserves provider-specific team metrics in the immutable import record', () => {
	const providerMetrics = {
		source: 'bleague_official_boxscore',
		possScope: 'shared_game_estimate',
		poss: 72.5,
		offRtg: 118.6,
		defRtg: 95.2,
		netRtg: 23.4,
	};
	const batch = buildImportBatch({
		...input,
		leagueId: 'bleague',
		groups: { team_game_stats: [{ game_id: 'BLEAGUE2026_1', team_id: 'nagasaki-velca', provider_metrics: JSON.stringify(providerMetrics) }] },
	});
	const statChunk = batch.chunks.find((file) => file.file.includes('team_game_stats'));
	assert.ok(statChunk);
	const record = JSON.parse(statChunk.content).rows[0].record;
	assert.deepEqual(JSON.parse(record.provider_metrics), providerMetrics);
});

test('omits unavailable provider metrics from team-stat import rows', () => {
	const batch = buildImportBatch({
		...input,
		groups: { team_game_stats: [{ game_id: '0022600055', team_id: '1610612755', pts: 100, provider_metrics: null }] },
	});
	const statChunk = batch.chunks.find((file) => file.file.includes('team_game_stats'));
	assert.ok(statChunk);
	const record = JSON.parse(statChunk.content).rows[0].record;
	assert.equal(Object.hasOwn(record, 'provider_metrics'), false);
});

test('splits a chunk when its byte limit is reached without misclassifying the next row as a duplicate', () => {
	const groups = { teams: input.groups.teams.slice(0, 2).map((team, index) => ({ ...team, note: `${index}-${'x'.repeat(120)}` })) };
	const oneRowBatch = buildImportBatch({ ...input, groups, maxRows: 1 });
	const oneRowBytes = oneRowBatch.manifest.chunks[0].byteLength;
	const split = buildImportBatch({ ...input, groups, maxRows: 10, maxBytes: oneRowBytes + 20 });
	assert.equal(split.manifest.chunks.length, 2);
	assert.deepEqual(validateImportManifestV1(split.manifest), []);
});
