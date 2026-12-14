import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * @file refreshWindow.mjs
 * @description Date window for a refresh run.
 *
 * A refresh that walks the whole season re-downloads and rebuilds thousands of games that
 * cannot change. The window narrows a run to the games that can still change: everything
 * on or after `--since`. The ids a run fetched are written beside the raw captures, so the
 * transform pass reads exactly the same set even when it runs as its own step.
 */

/** Name of the manifest written into the raw season directory. */
export const WINDOW_MANIFEST = '_window.json';

const DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;

/**
 * @description Validates a `--since` value.
 * @param {string|undefined} value - Raw CLI value.
 * @returns {string|undefined} The date when it is `YYYY-MM-DD`, otherwise undefined.
 */
export function normaliseSince(value) {
	if (value === undefined || value === null || String(value).trim() === '') return undefined;
	const text = String(value).trim();
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined;
	const parsed = new Date(`${text}T00:00:00Z`);
	if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) return undefined;
	return text;
}

/**
 * @description Reads the calendar date from a source value and compares it with the window.
 * @param {unknown} value - Date text, epoch number, or a date-time string.
 * @param {string} since - Inclusive window start (`YYYY-MM-DD`).
 * @returns {boolean} True when the date is known and on or after the window.
 */
export function isOnOrAfter(value, since) {
	const date = calendarDate(value);
	return date !== null && date >= since;
}

/**
 * @description Extracts a `YYYY-MM-DD` calendar date from a source value.
 * @param {unknown} value - Date text, epoch number, or a date-time string.
 * @returns {string|null} The calendar date, or null when it cannot be read.
 */
export function calendarDate(value) {
	if (value === undefined || value === null) return null;
	if (typeof value === 'number' || /^\d{10,13}$/.test(String(value))) {
		const raw = Number(value);
		if (!Number.isFinite(raw)) return null;
		const parsed = new Date(raw < 1e11 ? raw * 1000 : raw);
		return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
	}
	const text = String(value).trim();
	const prefix = text.match(DATE_PREFIX);
	if (prefix) return prefix[1];
	const parsed = new Date(text);
	return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

/**
 * @description Lists the `{ id, date }` pairs a schedule snapshot carries, for every schedule
 * shape the product leagues use (NBA/WNBA `leagueSchedule.gameDates`, Europe `games`,
 * NBL/B.League `data`). An unknown shape adds nothing, so a league without a readable
 * schedule simply runs without a window instead of guessing.
 * @param {unknown[]} snapshots - `scraper.schedules` or `[scraper.schedule]`.
 * @returns {Array<{id: string, date: string|null}>} Scheduled games.
 */
export function scheduleEntries(snapshots) {
	/** @type {Array<{id: string, date: string|null}>} */
	const entries = [];
	for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
		if (!snapshot || typeof snapshot !== 'object') continue;
		const dates = snapshot.leagueSchedule?.gameDates;
		if (Array.isArray(dates)) {
			for (const day of dates) {
				for (const game of day?.games ?? []) {
					const id = game?.gameId ?? game?.gameCode;
					if (!id) continue;
					entries.push({ id: String(id), date: calendarDate(game.gameDateTimeUTC ?? game.gameDateUTC ?? game.gameDateEst) });
				}
			}
		}
		for (const game of Array.isArray(snapshot.games) ? snapshot.games : []) {
			const id = game?.identifier ?? game?.id ?? game?.gameId;
			if (!id) continue;
			entries.push({ id: String(id), date: calendarDate(game.date ?? game.localDate ?? game.startDate) });
		}
		for (const game of Array.isArray(snapshot.data) ? snapshot.data : []) {
			const id = game?.scheduleKey ?? game?.id ?? game?.identifier;
			if (!id) continue;
			entries.push({
				id: String(id),
				date: calendarDate(game.gameDate ?? game.start_time_datetime ?? game.start_time ?? game.date),
			});
		}
	}
	return entries;
}

/**
 * @description Selects the games that are known to be settled before the window.
 *
 * Only a game whose schedule date is known and earlier than the window is skipped. A game
 * with no readable date stays eligible, so an unreadable schedule can never silently drop a
 * game that still counts; it only costs a download.
 * @param {Array<{id: string, date: string|null}>} entries - Schedule entries.
 * @param {string} since - Inclusive window start (`YYYY-MM-DD`).
 * @returns {{stale: Set<string>, dated: number, undated: number}} Ids to skip, and how many
 *   schedule entries carried a date.
 */
export function selectStaleIds(entries, since) {
	const stale = new Set();
	let dated = 0;
	let undated = 0;
	for (const entry of entries) {
		if (entry.date === null) {
			undated += 1;
			continue;
		}
		dated += 1;
		if (entry.date < since) stale.add(entry.id);
	}
	return { stale, dated, undated };
}

/**
 * @description Path of the window manifest inside a raw season directory.
 * @param {string} rawDirectory - Raw season directory.
 * @returns {string} Absolute manifest path.
 */
export function windowManifestPath(rawDirectory) {
	return path.join(rawDirectory, WINDOW_MANIFEST);
}

/**
 * @description Writes the window the extract pass fetched, so a later transform step reads
 * the same game set.
 * @param {string} rawDirectory - Raw season directory.
 * @param {{since: string, ids: string[]}} window - Window date and fetched ids.
 * @returns {Promise<void>}
 */
export async function writeWindowManifest(rawDirectory, window) {
	await fs.mkdir(rawDirectory, { recursive: true });
	const body = { since: window.since, ids: [...window.ids].sort() };
	await fs.writeFile(windowManifestPath(rawDirectory), `${JSON.stringify(body, null, 2)}\n`, 'utf8');
}

/**
 * @description Reads a window manifest written by the extract pass.
 * @param {string} rawDirectory - Raw season directory.
 * @returns {Promise<{since: string, ids: Set<string>}|null>} The window, or null when the
 *   directory holds no manifest.
 */
export async function readWindowManifest(rawDirectory) {
	try {
		const body = JSON.parse(await fs.readFile(windowManifestPath(rawDirectory), 'utf8'));
		if (!Array.isArray(body?.ids)) return null;
		return { since: String(body.since ?? ''), ids: new Set(body.ids.map(String)) };
	} catch {
		return null;
	}
}

/**
 * @description Decides which raw game ids a pass may read.
 * @param {{since?: string, windowIds?: Iterable<string>, rawDirectory: string}} options -
 *   Window date, in-memory ids from the extract pass, and the raw season directory.
 * @returns {Promise<Set<string>|null>} The allowed ids, or null when the pass is unlimited.
 */
export async function resolveWindowIds(options) {
	if (options.windowIds) return new Set([...options.windowIds].map(String));
	if (!options.since) return null;
	const manifest = await readWindowManifest(options.rawDirectory);
	return manifest ? manifest.ids : null;
}

/**
 * @description Drops raw capture file names outside the window.
 * @param {string[]} files - File names from the raw season directory.
 * @param {Set<string>|null} ids - Allowed game ids, or null for every file.
 * @returns {string[]} Files to read.
 */
export function filterWindowFiles(files, ids) {
	const kept = files.filter((file) => file.endsWith('.json') && !file.startsWith('_'));
	if (!ids) return kept;
	return kept.filter((file) => ids.has(file.replace(/\.sportradar_widget\.json$/, '').replace(/\.json$/, '')));
}
