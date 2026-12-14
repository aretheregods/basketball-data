import fs from 'node:fs';
import path from 'node:path';

/**
 * @file publishedContext.mjs
 * @description Reads the published-state file a refresh uses to skip games it already has.
 *
 * A runner starts with no memory of what the databases hold, so without this it fetches the
 * whole season again. `scripts/published_context.mjs` writes the file from the published
 * API; this module turns it into the ids a league's extract pass may skip.
 */

/** States that cannot change again, so their capture is not worth a download. */
export const SETTLED_STATES = Object.freeze(new Set(['final', 'forfeit']));

/** Registry path, so the ETL runner a plan names maps to the leagues it covers. */
const REGISTRY_PATH = '../../../cloudflare/packages/contracts/src/league-registry.json';

/**
 * @description Reads and validates a published-context file.
 * @param {string} filePath - Path from `--published`.
 * @returns {{leagues: Record<string, {games?: Array<Record<string, any>>, error?: string}>}} Context.
 * @throws {Error} When the file is missing or not a context file.
 */
export function readPublishedContext(filePath) {
	const absolute = path.resolve(filePath);
	let body;
	try {
		body = JSON.parse(fs.readFileSync(absolute, 'utf8'));
	} catch (error) {
		throw new Error(`--published file could not be read (${absolute}): ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!body || typeof body.leagues !== 'object' || body.leagues === null) {
		throw new Error(`--published file is not a published-context file: ${absolute}`);
	}
	return body;
}

/**
 * @description Builds the skip set for one ETL runner from the published context.
 *
 * The registry decides which league codes a runner covers (the Europe runner carries four
 * competitions), so a league is never matched by its spelling. A league whose read failed
 * contributes nothing: an unread league must cost a download, not a dropped game.
 * @param {{leagues: Record<string, {games?: Array<Record<string, any>>}>}} context - Published context.
 * @param {string} runner - ETL runner name from the refresh plan (e.g. `europe`).
 * @param {string} [registryPath] - Registry override, for tests.
 * @returns {{ids: Set<string>, leagues: string[], failed: string[]}} Settled game ids.
 */
export function settledGameIds(context, runner, registryPath = path.resolve(import.meta.dirname, REGISTRY_PATH)) {
	const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
	const codes = registry
		.filter((entry) => String(entry.etlRunner).toLowerCase() === String(runner).toLowerCase())
		.map((entry) => String(entry.code).toUpperCase());
	const ids = new Set();
	const seen = [];
	const failed = [];
	for (const code of codes) {
		const league = context.leagues[code];
		if (!league) continue;
		if (league.error || !Array.isArray(league.games)) {
			failed.push(code);
			continue;
		}
		seen.push(code);
		for (const game of league.games) {
			if (!game?.gameId) continue;
			if (SETTLED_STATES.has(String(game.gameState ?? '').toLowerCase())) ids.add(String(game.gameId));
		}
	}
	return { ids, leagues: seen, failed };
}
