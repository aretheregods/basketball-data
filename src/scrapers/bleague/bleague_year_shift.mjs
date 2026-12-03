/**
 * @file bleague_year_shift.mjs
 * @description Refuses B.League schedule rows whose provider date is exactly one year ahead
 * of the date the previous season's retained payload already gave the same schedule key.
 *
 * The defect this exists for is a provider labelling error, not a parser error: a B1 fixture
 * played in September before the next season opens is echoed into the following season's
 * day-scoped schedule feed one calendar year later, so the same schedule key carries two dates
 * exactly one year apart (audited in `scripts/audit_schedule_year_shift.mjs`). A game is played
 * once, so at most one of those dates is true, and the earlier season's payload is the captured
 * evidence for it.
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
export const YEAR_SHIFT_RULE_VERSION = 'bleague-schedule-year-shift-v1';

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
 * @description Decides whether one discovered fixture is a year-shifted copy of a fixture the
 * previous season's payload already places one year earlier.
 *
 * Both rows must carry the same schedule key and exact dates one year apart. A key that the prior
 * payload does not contain is left alone: an unrecorded fixture is a new game, not evidence of a
 * shift.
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
		if (scheduleRowDate(priorRow) !== expectedPriorDate) continue;
		return {
			rule: YEAR_SHIFT_RULE_VERSION,
			scheduleKey,
			date,
			priorDate: expectedPriorDate,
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
