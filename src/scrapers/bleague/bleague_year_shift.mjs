/**
 * @file bleague_year_shift.mjs
 * @description Refuses B.League schedule rows whose provider date is exactly one year ahead
 * of the date the previous season's retained payload already gave the same schedule key.
 *
 * The defect this exists for is a provider labelling error, not a parser error: a B1 fixture
 * played in September before the next season opens is echoed into the following season's
 * day-scoped schedule feed one calendar year later, so the same schedule key carries two dates
 * about one year apart (audited in `scripts/audit_schedule_year_shift.mjs`). A game is played
 * once, so at most one of those dates is true, and the earlier season's payload is the captured
 * evidence for it.
 *
 * The echoed date can be a day or two away from the date the prior payload recorded, because the
 * day-scoped feed serves a whole round and the harvester stamps the requested day onto every card
 * it returns. The captured case is key `506394`: the 2025 payload places it at 2026-09-27, while a
 * request for 2027-09-28 returns the same round byte-for-byte. An exact-date comparison therefore
 * missed the echo and admitted ten impossible future finals into the 2026 catalog, so the guard
 * tolerates a small round window instead of demanding an exact calendar match.
 *
 * The guard refuses the row instead of repairing it. Moving a date back a year would invent a
 * timestamp that no captured payload reports, so a shifted fixture is dropped from the capture and
 * named in the harvest log; the game stays in the catalog of the season that recorded its
 * unshifted date. Nothing here reads play-by-play, so the PBP `RecordDateTime` that corroborates
 * the unshifted date in the audit is not consulted at capture time.
 */

import fs from 'fs/promises';
import path from 'path';

/**
 * @description Version of the refusal record this module produces, so a log line can be traced
 * to the rule that produced it.
 * @type {string}
 */
export const YEAR_SHIFT_RULE_VERSION = 'bleague-schedule-year-shift-v2';

/**
 * @description Largest gap, in days, between the prior payload's date and the projected
 * one-year-earlier date that still counts as the same echoed round. Two days covers a weekend
 * round whose cards the feed serves for adjacent requested days.
 * @type {number}
 */
export const YEAR_SHIFT_DAY_TOLERANCE = 2;

/**
 * @description Reads the calendar date a schedule row claims.
 *
 * Only an exact `YYYY-MM-DD` date is used. A row with a missing or malformed date cannot be
 * adjudicated, and guessing one would defeat the point of the guard.
 *
 * @param {Object} row - Raw or parsed schedule row
 * @returns {string|null} `YYYY-MM-DD`, or null when the row carries no usable date
 */
export function scheduleRowDate(row) {
	const candidate = String(row?.gameDate ?? row?.scheduledStart ?? '').slice(0, 10);
	return /^\d{4}-\d{2}-\d{2}$/.test(candidate) ? candidate : null;
}

/**
 * @description Returns the same calendar date one year earlier.
 * @param {string} date - `YYYY-MM-DD`
 * @returns {string} `YYYY-MM-DD` shifted back one year
 */
export function oneYearEarlier(date) {
	const year = Number(date.slice(0, 4));
	return `${String(year - 1).padStart(4, '0')}${date.slice(4)}`;
}

/**
 * @description Absolute distance in whole days between two `YYYY-MM-DD` dates.
 * @param {string} left - First `YYYY-MM-DD` date
 * @param {string} right - Second `YYYY-MM-DD` date
 * @returns {number} Absolute day distance
 * @throws {Error} When either date is malformed (callers must check with :func:`scheduleRowDate`).
 */
export function dayDistance(left, right) {
	const toUtc = (date) => {
		const [year, month, day] = String(date).split('-').map(Number);
		return Date.UTC(year, month - 1, day);
	};
	const leftMs = toUtc(left);
	const rightMs = toUtc(right);
	if (!Number.isFinite(leftMs) || !Number.isFinite(rightMs)) {
		throw new Error(`Cannot measure the distance between ${left} and ${right}`);
	}
	return Math.round(Math.abs(leftMs - rightMs) / 86400000);
}

/**
 * @description Decides whether one discovered fixture is a year-shifted copy of a fixture the
 * previous season's payload already places one year earlier.
 *
 * Both rows must carry the same schedule key and dates within a small round window of one year
 * apart. A key that the prior payload does not contain is left alone: an unrecorded fixture is a
 * new game, not evidence of a shift.
 *
 * @param {Object} game - Fixture discovered by the current season's harvest
 * @param {Array<Object>} priorRows - Rows from the previous season's retained schedule payload
 * @returns {Object|null} Refusal record, or null when the row is not a year shift
 */
export function findYearShiftedGame(game, priorRows) {
	const scheduleKey = String(game?.scheduleKey ?? '').trim();
	const date = scheduleRowDate(game);
	if (!scheduleKey || date === null) return null;
	const rows = Array.isArray(priorRows) ? priorRows : [];
	const expectedPriorDate = oneYearEarlier(date);
	for (const priorRow of rows) {
		if (String(priorRow?.scheduleKey ?? '').trim() !== scheduleKey) continue;
		const priorDate = scheduleRowDate(priorRow);
		if (priorDate === null) continue;
		if (dayDistance(priorDate, expectedPriorDate) > YEAR_SHIFT_DAY_TOLERANCE) continue;
		return {
			rule: YEAR_SHIFT_RULE_VERSION,
			scheduleKey,
			date,
			priorDate,
			priorState: priorRow?.gameState ?? null,
			homeTeamName: game?.homeTeamName ?? '',
			awayTeamName: game?.awayTeamName ?? '',
		};
	}
	return null;
}

/**
 * @description Loads the previous season's retained schedule rows beside a season payload.
 *
 * The path is the season's own `schedule_<year>.json`, so the prior payload is its sibling
 * `schedule_<year - 1>.json`. A missing, unreadable or row-less prior payload is reported as
 * unavailable rather than treated as an empty season: absence of the evidence is not evidence that
 * no row shifted, and the caller should say so in its log.
 *
 * @param {string} schedulePath - Path of the current season's schedule payload
 * @returns {Promise<{ season: number|null, source: string|null, rows: Array<Object> }>}
 *          Prior season, payload path when it was read, and its rows
 */
export async function loadPriorSeasonRows(schedulePath) {
	const match = path.basename(String(schedulePath || '')).match(/^schedule_(\d{4})\.json$/);
	if (!match) return { season: null, source: null, rows: [] };
	const season = Number(match[1]);
	const priorPath = path.join(path.dirname(schedulePath), `schedule_${season - 1}.json`);
	try {
		const payload = JSON.parse(await fs.readFile(priorPath, 'utf8'));
		const rows = Array.isArray(payload?.data) ? payload.data : [];
		return { season: season - 1, source: priorPath, rows };
	} catch {
		return { season: season - 1, source: null, rows: [] };
	}
}
