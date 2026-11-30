#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const idsArg = args.find((arg) => arg.startsWith('--game-ids='));
const outputArg = args.find((arg) => arg.startsWith('--output-dir='));
const timeoutArg = args.find((arg) => arg.startsWith('--timeout='));
const gameIds = String(idsArg?.slice('--game-ids='.length) || '').split(',').map((id) => id.trim()).filter(Boolean);
const timeoutMs = Number(timeoutArg?.slice('--timeout='.length) || 12000);
const capturedAt = new Date().toISOString();
const runId = capturedAt.replace(/[:.]/g, '-');
const outputDir = path.resolve(outputArg?.slice('--output-dir='.length) || `data/raw/nba/pbp-source-audit/${capturedAt.slice(0, 10)}-expanded`);

if (!gameIds.length || gameIds.some((id) => !/^\d{10}$/.test(id)) || new Set(gameIds).size !== gameIds.length) {
	throw new TypeError('Pass a comma-separated, unique list of ten-digit IDs with --game-ids=.');
}
if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
	throw new RangeError('--timeout must be an integer between 1 and 30000 ms.');
}

await fs.mkdir(outputDir, { recursive: true });
const records = [];
for (const gameId of gameIds) {
	const url = `https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_${gameId}.json`;
	const response = await fetch(url, {
		headers: {
			'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
			accept: 'application/json', referer: 'https://www.nba.com/', origin: 'https://www.nba.com',
		},
		signal: AbortSignal.timeout(timeoutMs),
	});
	const body = await response.text();
	const hash = createHash('sha256').update(body).digest('hex');
	const file = `nba-cdn-${gameId}-status-${response.status}.json`;
	await fs.writeFile(path.join(outputDir, file), body, { flag: 'wx' });
	let payload = null;
	try { payload = JSON.parse(body); } catch { /* preserve the exact source body and report invalid JSON */ }
	const actions = payload?.game?.actions || payload?.game?.plays || payload?.actions || payload?.plays || [];
	records.push({ gameId, source: 'nba-cdn', url, status: response.status, contentType: response.headers.get('content-type'),
		capturedAtUtc: new Date().toISOString(), sha256: hash, bytes: Buffer.byteLength(body), actions: Array.isArray(actions) ? actions.length : null,
		file, parseableJson: payload !== null, completeActionFeed: response.ok && Array.isArray(actions) && actions.length > 0 });
}

const manifest = { audit: 'NBA PBP expanded sample capture', runId, capturedAtUtc: capturedAt,
	canonicalDatabaseModified: false, records };
await fs.writeFile(path.join(outputDir, `manifest-${runId}.json`), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ outputDir, requestedGames: gameIds.length,
	completeFeeds: records.filter((record) => record.completeActionFeed).length,
	records: records.map(({ gameId, status, bytes, actions, sha256, completeActionFeed }) =>
		({ gameId, status, bytes, actions, sha256, completeActionFeed })) }, null, 2));
