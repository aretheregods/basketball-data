/**
 * @file audit_schedule_year_shift.mjs
 * @description Detects schedule rows whose provider date is one year ahead of the season
 * that owns them.
 *
 * The B.League capture exposed the defect this exists for. The provider publishes an
 * "early cup" block of games in September; the same schedule key appears in the previous
 * season's schedule payload at its correct 2026 date and in the current season's payload
 * advanced to 2027. Nothing in the payloads says which date is right, so the catalog
 * recorded 26 completed games dated September 2027 while the PBP for the same schedule key
 * is timestamped September 2026.
 *
 * This audit does not repair the catalog. A date is not invented here: the script reports
 * that one schedule key carries two dates exactly one year apart, which makes the later one
 * a source labelling defect rather than evidence. The loader already excludes a game dated
 * after the audit day, so the affected rows cannot enter a model until the source is
 * reconciled.
 *
 * Run it with:
 *
 *     node scripts/audit_schedule_year_shift.mjs --league=basketball-data/data/raw/bleague \
 *         --report=../docs/analysis-audits/bleague-schedule-year-shift-2026-12-02.json
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * @description Returns the date year of one schedule row.
 * @param {Object} row - Raw schedule row.
 * @returns {number|null} Four-digit year, or null when the row carries no usable date.
 */
export function scheduleYear(row) {
	const date = String(row?.gameDate || row?.scheduledStart || '').slice(0, 10);
	const year = Number(date.slice(0, 4));
	return Number.isFinite(year) && year > 1900 ? year : null;
}

/**
 * @description Finds schedule keys whose date differs by exactly one year between seasons.
 *
 * A key present in two season payloads with dates exactly one year apart cannot have two
 * true dates: the game was played once. The pair is reported with the season labels that
 * claimed each date, so a reader can see which payload moved.
 *
 * @param {Array<{season: string, rows: Array<Object>}>} schedules - Season payloads.
 * @returns {Array<Object>} One entry per conflicting schedule key.
 */
export function findYearShiftedDuplicates(schedules) {
	const byKey = new Map();
	for (const schedule of schedules) {
		for (const row of schedule.rows || []) {
			const key = String(row?.scheduleKey || '').trim();
			const year = scheduleYear(row);
			if (!key || year === null) continue;
			const entry = byKey.get(key) || { key, observations: [] };
			entry.observations.push({
				season: String(schedule.season),
				date: String(row.gameDate || row.scheduledStart || '').slice(0, 10),
				year,
				state: row.gameState ?? null,
				homeScore: row.homeScore ?? null,
				awayScore: row.awayScore ?? null,
			});
			byKey.set(key, entry);
		}
	}
	const conflicts = [];
	for (const entry of byKey.values()) {
		const years = [...new Set(entry.observations.map((item) => item.year))].sort();
		if (years.length < 2) continue;
		const shifted = years.some((year) => years.includes(year + 1));
		if (!shifted) continue;
		entry.observations.sort((a, b) => a.date.localeCompare(b.date));
		conflicts.push({
			scheduleKey: entry.key,
			years,
			observations: entry.observations,
			// The later year is the suspicious one: a game cannot have been replayed a year
			// later under the same key and the same score.
			shiftedYear: years[years.length - 1],
			correctYear: years[0],
		});
	}
	return conflicts.sort((a, b) => a.scheduleKey.localeCompare(b.scheduleKey));
}

/**
 * @description Reads every `schedule_<season>.json` payload in a league raw directory.
 * @param {string} rawDirectory - Directory such as `basketball-data/data/raw/bleague`.
 * @returns {Array<{season: string, retrievedAt: string|null, rows: Array<Object>}>} Payloads.
 */
export function readSchedulePayloads(rawDirectory) {
	const files = fs.readdirSync(rawDirectory)
		.filter((name) => /^schedule_\d{4}\.json$/.test(name))
		.sort();
	return files.map((name) => {
		const payload = JSON.parse(fs.readFileSync(path.join(rawDirectory, name), 'utf8'));
		return {
			season: String(payload.season ?? name.replace(/\D/g, '')),
			retrievedAt: payload.retrieved_at ?? null,
			rows: Array.isArray(payload.data) ? payload.data : [],
		};
	});
}

/**
 * @description Returns the PBP record year for a schedule key, when one was captured.
 *
 * The provider's play-by-play rows carry a `RecordDateTime` for the game's own start. That
 * timestamp is independent of the schedule payload's `gameDate`, so it can adjudicate which
 * of two dates is the one the game was actually played on.
 *
 * @param {string} pbpDirectory - Directory such as `data/raw/bleague/pbp`.
 * @param {string} scheduleKey - Provider schedule key.
 * @returns {number|null} Record year, or null when no PBP payload exists.
 */
export function pbpRecordYear(pbpDirectory, scheduleKey) {
	let seasons;
	try {
		seasons = fs.readdirSync(pbpDirectory);
	} catch {
		return null;
	}
	for (const season of seasons) {
		const candidate = path.join(pbpDirectory, season, `BLEAGUE${season}_${scheduleKey}.json`);
		if (!fs.existsSync(candidate)) continue;
		const payload = JSON.parse(fs.readFileSync(candidate, 'utf8'));
		const event = (payload.PlayByPlays || []).find((row) => row.RecordDateTime);
		const year = Number(String(event?.RecordDateTime || '').slice(0, 4));
		if (Number.isFinite(year) && year > 1900) return year;
	}
	return null;
}

/**
 * @description Audits one league's schedule payloads and returns a JSON-serializable report.
 * @param {string} rawDirectory - League raw directory.
 * @returns {Object} Report payload.
 */
export function buildReport(rawDirectory) {
	const schedules = readSchedulePayloads(rawDirectory);
	const conflicts = findYearShiftedDuplicates(schedules);
	const pbpDirectory = path.join(rawDirectory, 'pbp');
	for (const conflict of conflicts) {
		conflict.pbpRecordYear = pbpRecordYear(pbpDirectory, conflict.scheduleKey);
	}
	return {
		auditVersion: 'schedule-year-shift-v1',
		generatedAt: new Date().toISOString(),
		rawDirectory,
		schedulePayloads: schedules.map((schedule) => ({
			season: schedule.season,
			retrievedAt: schedule.retrievedAt,
			rows: schedule.rows.length,
		})),
		conflictCount: conflicts.length,
		conflicts,
		interpretation: (
			'A schedule key carrying two dates exactly one year apart describes one game played ' +
			'once, so the later date is a source labelling defect. This audit does not rewrite ' +
			'the catalog: the loader excludes a game dated after the audit day, and the affected ' +
			'rows stay outside every model until the provider date is reconciled.'
		),
	};
}

/**
 * @description Command-line entry point.
 * @param {string[]} argv - Process arguments.
 * @returns {number} Exit code.
 */
export function main(argv = process.argv.slice(2)) {
	const options = Object.fromEntries(
		argv.filter((argument) => argument.startsWith('--')).map((argument) => {
			const [name, ...rest] = argument.replace(/^--/, '').split('=');
			return [name, rest.join('=')];
		}),
	);
	if (!options.league) {
		console.error('usage: node scripts/audit_schedule_year_shift.mjs --league=<raw dir> [--report=<path>]');
		return 2;
	}
	const report = buildReport(options.league);
	if (options.report) {
		// `wx` refuses to overwrite: an audit artifact is evidence, not a working file.
		fs.writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
	}
	for (const conflict of report.conflicts) {
		console.log(
			`${conflict.scheduleKey} ${conflict.years.join(' -> ')} ` +
			`shifted=${conflict.shiftedYear} pbp=${conflict.pbpRecordYear ?? 'no pbp'}`,
		);
	}
	console.log(`conflicts: ${report.conflictCount}`);
	return 0;
}

if (process.argv[1] && process.argv[1].endsWith('audit_schedule_year_shift.mjs')) {
	process.exitCode = main();
}
