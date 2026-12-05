/**
 * @description Documents how much of the archived NBA play-by-play carries the provider
 * possession marker, and from which payload it comes.
 *
 * Only the CDN liveData payload carries `action.possession`; the game page embeds the same
 * actions without it. The harvester now tries the CDN first, but this archive cannot be
 * refetched from a host the CDN blocks, so the audit reports the fixed, measured coverage
 * rather than assuming future captures will match it.
 *
 * Read-only over the capture archive; writes only the requested JSON artifact.
 *
 * Usage:
 *   node basketball-data/scripts/audit_nba_marker_coverage.mjs \
 *     --raw=basketball-data/data/raw/nba \
 *     --out=docs/analysis-audits/nba-marker-coverage-2026-12-05.json
 */

import fs from 'fs/promises';
import path from 'path';

/**
 * @description Reads a `--name=value` flag from argv.
 * @param {string[]} argv - Process arguments.
 * @param {string} name - Flag name without dashes.
 * @returns {string|null} The value, or null when absent.
 */
function readFlag(argv, name) {
	const prefix = `--${name}=`;
	return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) || null;
}

/**
 * @description Reads the play array from any supported NBA PBP payload shape.
 * @param {any} payload - Raw PBP payload.
 * @returns {Object[]} Play rows, or an empty array.
 */
function readActions(payload) {
	const actions = payload?.game?.actions || payload?.game?.plays || payload?.actions || payload?.plays;
	return Array.isArray(actions) ? actions : [];
}

const argv = process.argv.slice(2);
const rawRoot = readFlag(argv, 'raw');
const outPath = readFlag(argv, 'out');
if (!rawRoot || !outPath) {
	console.error('Usage: node audit_nba_marker_coverage.mjs --raw=<dir> --out=<path>');
	process.exit(2);
}

const seasons = [];
for (const entry of await fs.readdir(path.resolve(rawRoot), { withFileTypes: true })) {
	if (!entry.isDirectory() || !/^\d{4}$/.test(entry.name)) continue;
	const seasonPath = path.join(path.resolve(rawRoot), entry.name);
	const summary = { season: entry.name, games: 0, gamesWithAnyMarker: 0, gamesFullyMarked: 0, actions: 0, markedActions: 0 };
	for (const file of await fs.readdir(seasonPath)) {
		if (!file.endsWith('.json')) continue;
		let payload;
		try {
			payload = JSON.parse(await fs.readFile(path.join(seasonPath, file), 'utf8'));
		} catch {
			continue;
		}
		const actions = readActions(payload);
		if (actions.length === 0) continue;
		summary.games++;
		summary.actions += actions.length;
		const marked = actions.filter((action) => Number.isFinite(Number(action?.possession)) && Number(action.possession) !== 0).length;
		summary.markedActions += marked;
		if (marked > 0) summary.gamesWithAnyMarker++;
		// A fully marked game is the transformer's own acceptance condition: every action either
		// carries a possession or is a period/empty boundary action that cannot hold one. The
		// boundary actions carry no eventTypeID, so an undefined type counts as a boundary.
		const isBoundary = (action) => {
			const type = action?.eventTypeID;
			if (type === undefined || type === null) {
				// The page payload has no eventTypeID on any action and no possession field at all;
				// a CDN period row is the only action allowed to carry neither.
				return action?.possession === undefined || action?.possession === null || Number(action.possession) === 0;
			}
			return [0, 12, 13].includes(Number(type));
		};
		const hasMarkerField = actions.some((action) => action?.possession !== undefined);
		const fullyMarked = hasMarkerField && actions.every((action) => isBoundary(action)
			|| (Number.isFinite(Number(action?.possession)) && Number(action.possession) !== 0));
		if (fullyMarked) summary.gamesFullyMarked++;
	}
	summary.markedShare = summary.actions > 0 ? Number((summary.markedActions / summary.actions).toFixed(4)) : 0;
	seasons.push(summary);
}

const artifact = {
	generatedAt: new Date().toISOString(),
	source: 'archived NBA play-by-play payloads under the harvester cache root',
	markerField: 'action.possession',
	payloadNote:
		'Only cdn.nba.com/static/json/liveData/playbyplay carries action.possession. The nba.com game page ' +
		'embeds the same actions without the field, so a page capture is always formula-estimated. The harvester ' +
		'tries the CDN first from 2026-12-05; the archived seasons below predate that preference and are final.',
	seasons
};

await fs.mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
await fs.writeFile(path.resolve(outPath), `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
console.log(JSON.stringify(artifact, null, 2));
