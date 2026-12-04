import fs from 'fs/promises';
import path from 'path';

/**
 * @description Normalizes a Chinese player name for same-game identity matching. Provider
 * aliases drop or add middle dots and spacing, so comparison uses NFKC plus removal of
 * whitespace and Chinese/Latin middle dots only; it never transliterates.
 * @param {string|null|undefined} value - Player name or alias
 * @returns {string} Normalized name key
 */
export function cbaPlayerIdentityNameKey(value) {
	return String(value ?? '')
		.normalize('NFKC')
		.replace(/[\s\u00b7\u30fb\u2022\uff65\u3002]/gu, '')
		.toLowerCase();
}

/**
 * @description Validated period-break supplement for one game.
 * @typedef {Object} CbaSupplement
 * @property {string} gameId - Unified game identifier
 * @property {string} source - Provider namespace (e.g. `hupu`)
 * @property {string} sourceCaptureSha256 - Hash of the capture the rows came from
 * @property {Array<{providerId: string, name: string, teamId: string}>} players - Provider roster rows
 * @property {Map<number, {home: string[], away: string[]}>} periodStarts - Declared fives per period
 * @property {Array<{period: number, inId: string, outId: string}>} substitutions - Break substitutions in canonical ids
 */

/**
 * @description Validates a supplement payload. A period's five is accepted only when each
 * side names exactly five distinct canonical player ids; anything else is ignored rather than
 * repaired, and a supplement with no valid period is not a source.
 * @param {Record<string, any>} payload - Parsed supplement file
 * @param {string} gameId - Unified game identifier
 * @returns {CbaSupplement|null} Validated supplement, or null
 */
export function normalizeCbaSupplement(payload, gameId) {
	if (!payload || typeof payload !== 'object') return null;
	const source = String(payload.source ?? '').trim();
	if (!source) return null;

	const periodStarts = new Map();
	for (const entry of Array.isArray(payload.periods) ? payload.periods : []) {
		if (!entry || typeof entry !== 'object') continue;
		const period = Number(entry.period);
		if (!Number.isInteger(period) || period < 2) continue;
		const home = Array.isArray(entry.home) ? entry.home.map(String) : [];
		const away = Array.isArray(entry.away) ? entry.away.map(String) : [];
		if (home.length !== 5 || away.length !== 5) continue;
		if (new Set(home).size !== 5 || new Set(away).size !== 5) continue;
		periodStarts.set(period, { home, away });
	}
	// A period-break substitution is source evidence too: the official feed deletes these
	// rows, so a supplement may carry them instead of (or alongside) declared fives. A row
	// with a missing id is dropped rather than repaired.
	const substitutions = [];
	for (const entry of Array.isArray(payload.substitutions) ? payload.substitutions : []) {
		if (!entry || typeof entry !== 'object') continue;
		const period = Number(entry.period);
		const inId = entry.inId !== undefined && entry.inId !== null ? String(entry.inId) : '';
		const outId = entry.outId !== undefined && entry.outId !== null ? String(entry.outId) : '';
		if (!Number.isInteger(period) || period < 2 || !inId || !outId || inId === outId) continue;
		substitutions.push({ period, inId, outId });
	}
	if (periodStarts.size === 0 && substitutions.length === 0) return null;

	const players = [];
	for (const entry of Array.isArray(payload.players) ? payload.players : []) {
		if (!entry || typeof entry !== 'object') continue;
		const providerId = entry.providerId !== undefined && entry.providerId !== null ? String(entry.providerId) : '';
		const name = String(entry.name ?? '').trim();
		const teamId = entry.teamId !== undefined && entry.teamId !== null ? String(entry.teamId) : '';
		if (!providerId || !name || !teamId) continue;
		players.push({ providerId, name, teamId });
	}

	return {
		gameId: String(gameId),
		source,
		sourceCaptureSha256: String(payload.sourceCaptureSha256 ?? ''),
		players,
		periodStarts,
		substitutions,
	};
}

/**
 * @description Resolves the supplement file path for a game. Supplements live beside the
 * official payload cache under `data/raw/cba/<season>/supplements/<scheduleId>.json` so the
 * flat game scan never treats a supplement as a game.
 * @param {string|number} season - Season start year
 * @param {string} gameId - Unified game identifier (e.g. `CBA2026_100121181`)
 * @param {string} [root='data/raw/cba'] - Raw data root
 * @returns {string} Absolute supplement path
 */
export function cbaSupplementPath(season, gameId, root = 'data/raw/cba') {
	const scheduleId = String(gameId ?? '').split('_')[1] || String(gameId ?? '');
	return path.resolve(root, String(season), 'supplements', `${scheduleId}.json`);
}

/**
 * @description Reads and validates one game's supplement. Missing or malformed files are
 * reported as absent, never synthesized.
 * @param {string|number} season - Season start year
 * @param {string} gameId - Unified game identifier
 * @param {{root?: string}} [options] - Raw data root override
 * @returns {Promise<CbaSupplement|null>} Validated supplement, or null
 */
export async function readCbaSupplement(season, gameId, options = {}) {
	try {
		const content = await fs.readFile(cbaSupplementPath(season, gameId, options.root), 'utf8');
		return normalizeCbaSupplement(JSON.parse(content), gameId);
	} catch {
		return null;
	}
}
