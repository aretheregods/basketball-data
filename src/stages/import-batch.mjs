import { createHash } from 'node:crypto';

const RECORD_TYPES = ['competitions', 'teams', 'games', 'players', 'team_game_stats', 'player_game_stats', 'historical_pbp_archives', 'historical_pbp_periods', 'historical_pbp_events', 'historical_pbp_stints'];

/**
 * Build deterministic, independently checksummed JSON chunks for a shared D1 import.
 * @param {{leagueId: string, season: string|number, sourceVersion: string|null, transformVersion?: string|null, snapshotMode?: 'delta'|'complete', target: {service: string, databaseName: string}, groups: Partial<Record<string, Record<string, unknown>[]>>, maxRows?: number, maxBytes?: number, filePrefix?: string}} input - ETL rows and target metadata.
 * @returns {{manifest: object, chunks: Array<{file: string, content: string}>}} Versioned manifest and serialized chunk files.
 */
export function buildImportBatch(input) {
	const maxRows = input.maxRows ?? 500;
	const maxBytes = input.maxBytes ?? 1_000_000;
	if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error('maxRows must be a positive integer');
	if (!Number.isInteger(maxBytes) || maxBytes < 256) throw new Error('maxBytes must be at least 256');
	const groups = Object.fromEntries(RECORD_TYPES.map((type) => [type, (input.groups[type] ?? []).map((row) =>
		Object.fromEntries(Object.entries(row).filter(([key, value]) => key !== 'synced'
			&& !(type === 'team_game_stats' && key === 'provider_metrics' && (value === null || value === undefined || value === '')))))]));
	for (const [type, rows] of Object.entries(groups)) {
		if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
			throw new Error(`${type} rows must be objects`);
		}
	}
	const idempotencyKey = sha256(stableStringify({
		leagueId: input.leagueId,
		season: String(input.season),
		sourceVersion: input.sourceVersion,
		transformVersion: input.transformVersion ?? null,
		snapshot: { mode: input.snapshotMode ?? 'delta' },
		target: input.target,
		groups,
	}));
	const importId = idempotencyKey;
	const chunks = [];
	const identityMappings = new Map();
	const rowKeys = new Set();
	const counts = Object.fromEntries(RECORD_TYPES.map((type) => [type, groups[type].length]));
	let ordinal = 0;

	for (const recordType of RECORD_TYPES) {
		const rows = groups[recordType];
		let offset = 0;
		let part = 0;
		while (offset < rows.length) {
			const selected = [];
			const emptyBody = stableStringify({ schemaVersion: '1.0', importId, chunkId: `${recordType}-${String(part).padStart(4, '0')}`, ordinal, recordType, rows: [] });
			let selectedRowsBytes = 0;
			while (offset < rows.length && selected.length < maxRows) {
				const normalized = normalizeRow(recordType, rows[offset], input.leagueId);
				if (rowKeys.has(normalized.rowKey)) throw new Error(`Duplicate stable row key in import: ${normalized.rowKey}`);
				const normalizedJson = stableStringify(normalized);
				// Measure the stable JSON envelope plus cached row lengths instead of
				// serializing every growing candidate array (quadratic on large PBP sets).
				const candidateBytes = Buffer.byteLength(emptyBody) - 2 + selectedRowsBytes + (selected.length ? 1 : 0) + Buffer.byteLength(normalizedJson) + 1;
				if (candidateBytes > maxBytes && selected.length > 0) break;
				if (candidateBytes > maxBytes) throw new Error(`${recordType} row ${normalized.rowKey} exceeds the ${maxBytes}-byte chunk limit`);
				rowKeys.add(normalized.rowKey);
				selected.push(normalized);
				selectedRowsBytes += Buffer.byteLength(normalizedJson);
				for (const identity of normalized.identities) identityMappings.set(identityKey(identity), identity);
				offset++;
			}
			const chunkId = `${recordType}-${String(part).padStart(4, '0')}`;
			const file = `${input.filePrefix ?? 'chunks'}/${chunkId}.json`;
			const content = `${stableStringify({ schemaVersion: '1.0', importId, chunkId, ordinal, recordType, rows: selected })}\n`;
			chunks.push({
				file,
				content,
				descriptor: {
					chunkId,
					ordinal,
					recordType,
					file,
					sha256: sha256(content),
					byteLength: Buffer.byteLength(content),
					rowCount: selected.length,
				},
			});
			ordinal++;
			part++;
		}
	}

	const manifest = {
		schemaVersion: '1.0',
		importId,
		idempotencyKey,
		leagueId: input.leagueId,
		season: String(input.season),
		generatedAt: new Date().toISOString(),
		sourceVersion: input.sourceVersion,
		transformVersion: input.transformVersion ?? null,
		snapshot: { mode: input.snapshotMode ?? 'delta' },
		target: input.target,
		counts,
		chunkPolicy: { maxRows, maxBytes },
		identityMappings: [...identityMappings.values()].sort((left, right) => identityKey(left).localeCompare(identityKey(right))),
		chunks: chunks.map((chunk) => chunk.descriptor),
	};
	return { manifest, chunks: chunks.map(({ file, content }) => ({ file, content })) };
}

function normalizeRow(recordType, record, leagueId) {
	const field = (name) => record[name] === undefined || record[name] === null ? null : String(record[name]);
	const identities = [];
	const addIdentity = (entityType, sourceId) => {
		if (sourceId === null || sourceId === '') return;
		identities.push({ entityType, sourceSystem: `basketball-data:${leagueId}`, sourceId, canonicalId: sourceId });
	};
	let rowKey;
	switch (recordType) {
		case 'competitions': rowKey = `competition:${field('id')}`; addIdentity('competition', field('id')); break;
		case 'teams': rowKey = `team:${field('id')}`; addIdentity('team', field('id')); break;
		case 'games':
			rowKey = `game:${field('id')}`;
			addIdentity('game', field('id'));
			addIdentity('team', field('home_team_id'));
			addIdentity('team', field('away_team_id'));
			addIdentity('competition', field('competition_id'));
			break;
		case 'players': rowKey = `player:${field('id')}`; addIdentity('player', field('id')); break;
		case 'team_game_stats':
			rowKey = `team_game_stats:${field('game_id')}:${field('team_id')}`;
			addIdentity('game', field('game_id'));
			addIdentity('team', field('team_id'));
			break;
		case 'player_game_stats':
			rowKey = `player_game_stats:${field('game_id')}:${field('player_id')}`;
			addIdentity('game', field('game_id'));
			addIdentity('team', field('team_id'));
			addIdentity('player', field('player_id'));
			break;
		case 'historical_pbp_archives':
			rowKey = `historical_pbp_archives:${field('game_id')}`;
			addIdentity('game', field('game_id'));
			break;
		case 'historical_pbp_periods':
			rowKey = `historical_pbp_periods:${field('game_id')}:${field('period')}:${field('part')}`;
			addIdentity('game', field('game_id'));
			break;
		case 'historical_pbp_events':
		case 'historical_pbp_stints':
			rowKey = `${recordType}:${field(recordType === 'historical_pbp_events' ? 'event_id' : 'stint_id')}`;
			addIdentity('game', field('game_id'));
			break;
		default: throw new Error(`Unsupported import record type: ${recordType}`);
	}
	if (rowKey.includes('null')) throw new Error(`${recordType} row is missing its stable identity fields`);
	return { rowKey, identities, record: Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'synced')) };
}

function identityKey(identity) {
	return `${identity.entityType}\u0000${identity.sourceSystem}\u0000${identity.sourceId}\u0000${identity.canonicalId}`;
}

function sha256(value) {
	return createHash('sha256').update(value).digest('hex');
}

function stableStringify(value) {
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
	if (value && typeof value === 'object') {
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
	}
	return JSON.stringify(value);
}
