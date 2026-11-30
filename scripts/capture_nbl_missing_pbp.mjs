#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const TARGET_GAME_IDS = [
	'O2026_374c5a9d-58ad-11f1-8829-1daf76a0ede8',
	'O2026_37514d45-58ad-11f1-917b-0f009f2e4d02',
];

/** Use the same public-site request context as the NBL Rosetta harvester. */
export function nblRosettaHeaders() {
	return {
		'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
		'Accept': 'application/json',
		'Origin': 'https://www.nbl.com.au',
		'Referer': 'https://www.nbl.com.au/',
	};
}

/** Validate a Rosetta match response against its exact official season-schedule row. */
export function validateNblRosettaCapture(scheduleRow, responsePayload) {
	const matches = responsePayload?.data;
	const match = Array.isArray(matches) ? matches[0] : matches;
	const errors = [];
	if (!match || typeof match !== 'object') return { valid: false, errors: ['missing match object'], match: null };
	if (String(match.id) !== String(scheduleRow.id)) errors.push('Rosetta match ID mismatch');
	if (String(match.external_media_id) !== String(scheduleRow.external_media_id)) errors.push('FIBA media ID mismatch');
	for (const side of ['home', 'away']) {
		if (String(match[`${side}_team`]?.name ?? '') !== String(scheduleRow[`${side}_team`]?.name ?? '')) errors.push(`${side} team mismatch`);
		if (Number(match[`${side}_score`]) !== Number(scheduleRow[`${side}_score`])) errors.push(`${side} final score mismatch`);
	}
	if (!Array.isArray(match.play_by_play) || match.play_by_play.length === 0) errors.push('missing event-level PBP');
	return { valid: errors.length === 0, errors, match };
}

/** Capture only the two audited missing schedule games under the ignored raw-source audit directory. */
export async function captureNblMissingPbp({ root = path.resolve(import.meta.dirname, '..'), fetchImpl = fetch } = {}) {
	const schedulePath = path.join(root, 'data/raw/nbl/schedule_2026.json');
	const schedulePayload = JSON.parse(await fs.readFile(schedulePath, 'utf8'));
	const scheduleRows = Array.isArray(schedulePayload) ? schedulePayload : schedulePayload.data;
	if (!Array.isArray(scheduleRows)) throw new Error('NBL season schedule capture has no data array');
	const scheduleById = new Map(scheduleRows.map((row) => [String(row.id), row]));
	const captureRoot = path.join(root, 'data/raw/nbl/pbp-source-audit/2026-11-29');
	const relativeCaptureRoot = path.relative(path.join(root, 'data/raw/nbl/pbp-source-audit'), captureRoot);
	if (relativeCaptureRoot.startsWith('..') || path.isAbsolute(relativeCaptureRoot)) throw new Error('Capture target escaped the ignored NBL source-audit directory');
	await fs.mkdir(captureRoot, { recursive: true });
	const records = [];
	for (const gameId of TARGET_GAME_IDS) {
		const scheduleRow = scheduleById.get(gameId.replace(/^O2026_/, '')) || scheduleById.get(gameId);
		if (!scheduleRow) throw new Error(`Exact NBL schedule row not found: ${gameId}`);
		const matchId = String(scheduleRow.id);
		const url = `https://prod.rosetta.nbl.com.au/get/match/${matchId}/live/all`;
		const response = await fetchImpl(url, { headers: nblRosettaHeaders() });
		const text = await response.text();
		if (!response.ok) throw new Error(`NBL Rosetta returned HTTP ${response.status} for ${matchId}`);
		const validation = validateNblRosettaCapture(scheduleRow, JSON.parse(text));
		if (!validation.valid) throw new Error(`NBL capture validation failed for ${matchId}: ${validation.errors.join(', ')}`);
		const file = `rosetta-${matchId}.json`;
		await fs.writeFile(path.join(captureRoot, file), text, 'utf8');
		records.push({ gameId: gameId.startsWith('O') ? gameId : `O2026_${matchId}`, url, httpStatus: response.status,
			file: path.join(captureRoot, file), sha256: createHash('sha256').update(text).digest('hex'),
			bytes: Buffer.byteLength(text), externalMediaId: String(scheduleRow.external_media_id),
			startTime: scheduleRow.start_time_datetime || scheduleRow.start_time,
			teams: [validation.match.home_team.name, validation.match.away_team.name],
			scores: [Number(validation.match.home_score), Number(validation.match.away_score)],
			eventRows: validation.match.play_by_play.length,
			periods: [...new Set(validation.match.play_by_play.map((event) => Number(event.period)))].sort((a, b) => a - b),
		});
	}
	const manifest = { auditVersion: 'nbl-exact-pbp-source-capture-v1', capturedAt: new Date().toISOString(),
		source: 'official NBL Rosetta match endpoint', records };
	await fs.writeFile(path.join(captureRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
	return manifest;
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) console.log(JSON.stringify(await captureNblMissingPbp(), null, 2));
