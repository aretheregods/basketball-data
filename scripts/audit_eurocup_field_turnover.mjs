#!/usr/bin/env node
/**
 * @file audit_eurocup_field_turnover.mjs
 * @description Measures how much of a league's field carries over from one season to the next.
 *
 * The chronological baseline gives a season opener a prior drawn from that team's previous
 * season in the same catalog. That is only meaningful if the club is in the field twice. A
 * competition whose entrants are picked each season is not a closed league, and a prior the
 * model cannot observe is not a prior.
 *
 * EuroCup is the case this exists for. Its 2024 and 2025 seasons each held 20 clubs, the 2026
 * season holds 32, and the three seasons together involve 47 distinct clubs: ten of the twenty
 * 2024 clubs did not play in 2025, and seventeen of the thirty-two 2026 clubs are new to the
 * captured data. The catalog also carries no qualifying-round games at all (`event_type` is
 * `league_game` on every row, with no special event), so the entry route that decides the
 * field is not captured: the audit reports that as a source limit rather than guessing at a
 * qualifying round.
 *
 * Run it with:
 *
 *     node scripts/audit_eurocup_field_turnover.mjs \
 *         --database=data/SQL/EUROCUP.sqlite \
 *         --report=../docs/analysis-audits/eurocup-field-turnover-2026-12-02.json
 */

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/**
 * @description Runs one query against a catalog path or an already-open database.
 *
 * A path is opened and closed here so a caller cannot leak a handle; an open database is
 * left open, which lets a test read the same catalog twice without rewriting it.
 *
 * @param {string|DatabaseSync} databaseOrPath - Catalog path or open database.
 * @param {string} sql - Query to run.
 * @returns {Array<Object>} Result rows.
 */
function queryRows(databaseOrPath, sql) {
	if (typeof databaseOrPath !== 'string') return databaseOrPath.prepare(sql).all();
	const database = new DatabaseSync(databaseOrPath);
	try {
		return database.prepare(sql).all();
	} finally {
		database.close();
	}
}

/**
 * @description Returns each season's completed-game field as a set of team ids.
 *
 * Both the home and the away side are counted, so a club that only ever played away is still
 * in the field. Only `final` games with both scores are read: a scheduled game names a club
 * that has not played in the season yet.
 *
* @param {string|DatabaseSync} databaseOrPath - League SQLite catalog, or an open database.
 * @returns {Map<string, Set<string>>} Season label to team-id set, ascending by season.
 */
export function readSeasonFields(databaseOrPath) {
	const rows = queryRows(
		databaseOrPath,
		`SELECT g.season_id AS season, g.home_team_id AS team
		 FROM games g
		 WHERE g.game_state = 'final' AND g.home_score IS NOT NULL
		   AND g.away_score IS NOT NULL
		 UNION
		 SELECT g.season_id AS season, g.away_team_id AS team
		 FROM games g
		 WHERE g.game_state = 'final' AND g.home_score IS NOT NULL
		   AND g.away_score IS NOT NULL`,
	);
	const fields = new Map();
	for (const row of rows) {
		const season = String(row.season);
		const field = fields.get(season) || new Set();
		field.add(String(row.team));
		fields.set(season, field);
	}
	return new Map([...fields.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

/**
 * @description Summarizes each season's field size and the turnover into the next season.
 *
 * A carried club is in both seasons' fields. A club can leave the field without being
 * relegated and can enter without being promoted, so the counts are reported as observed
 * movement rather than as promotion or relegation.
 *
 * @param {Map<string, Set<string>>} fields - Season label to team-id set.
 * @returns {{seasons: Array<Object>, transitions: Array<Object>}} Field sizes and turnover.
 */
export function summarizeFieldTurnover(fields) {
	const seasons = [];
	const transitions = [];
	const labels = [...fields.keys()];
	for (const [index, season] of labels.entries()) {
		const field = fields.get(season);
		const next = labels[index + 1] === undefined ? null : fields.get(labels[index + 1]);
		const carried = next ? [...field].filter((team) => next.has(team)) : [];
		const entry = {
			season,
			fieldSize: field.size,
			carriedIntoNextSeason: next ? carried.length : null,
			nextSeasonFieldSize: next ? next.size : null,
		};
		seasons.push(entry);
		if (!next) continue;
		transitions.push({
			from: season,
			to: labels[index + 1],
			carried: carried.length,
			leftField: field.size - carried.length,
			enteredField: next.size - carried.length,
			carriedShareOfFrom: round(field.size ? carried.length / field.size : null),
			carriedShareOfNext: round(next.size ? carried.length / next.size : null),
		});
	}
	return { seasons, transitions };
}

/**
 * @description Rounds a ratio to three decimals, keeping a missing value missing.
 * @param {number|null} value - Ratio or null.
 * @returns {number|null} Rounded ratio or null.
 */
function round(value) {
	return value === null ? null : Math.round(value * 1000) / 1000;
}

/**
 * @description Inventories each game's recorded event type and special-event flag.
 *
 * A qualifying round would have to be recorded as something other than a league game. The
 * inventory is what makes "qualifying rounds were not captured" a measured statement.
 *
 * @param {string|DatabaseSync} databaseOrPath - League SQLite catalog, or an open database.
 * @returns {Array<{eventType: string, specialEvent: number, rows: number}>} Counts.
 */
export function readEventTypeInventory(databaseOrPath) {
	const rows = queryRows(
		databaseOrPath,
		`SELECT event_type AS eventType,
		        COALESCE(is_special_event, 0) AS specialEvent,
		        COUNT(*) AS rows
		 FROM games GROUP BY 1, 2 ORDER BY 1, 2`,
	);
	return rows.map((row) => ({
		eventType: String(row.eventType),
		specialEvent: Number(row.specialEvent),
		rows: Number(row.rows),
	}));
}

/**
 * @description Builds the JSON-serializable turnover report for one catalog.
 * @param {string} databasePath - League SQLite catalog.
 * @returns {Object} Report payload.
 */
export function buildReport(databasePath) {
	const fields = readSeasonFields(databasePath);
	const { seasons, transitions } = summarizeFieldTurnover(fields);
	const union = new Set();
	for (const field of fields.values()) for (const team of field) union.add(team);
	const inventory = readEventTypeInventory(databasePath);
	const smallestField = seasons.reduce(
		(size, season) => (size === null ? season.fieldSize : Math.min(size, season.fieldSize)),
		null,
	);
	const largestField = seasons.reduce(
		(size, season) => (size === null ? season.fieldSize : Math.max(size, season.fieldSize)),
		null,
	);
	return {
		auditVersion: 'league-field-turnover-v1',
		generatedAt: new Date().toISOString(),
		database: databasePath,
		seasons,
		transitions,
		distinctClubs: union.size,
		smallestField,
		largestField,
		eventTypes: inventory,
		capturesQualifyingRound: inventory.some(
			(row) => !/league_game/i.test(row.eventType) || row.specialEvent !== 0,
		),
		interpretation: (
			'A season opener receives a prior drawn from that club\'s previous season in the ' +
			'same catalog, so the prior only exists where the club is in the field twice. This ' +
			'audit measures carried, leaving and entering clubs between consecutive seasons; it ' +
			'does not call the movement promotion or relegation, which the catalog does not record.'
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
		argv
			.filter((argument) => argument.startsWith('--'))
			.map((argument) => {
				const [name, ...rest] = argument.replace(/^--/, '').split('=');
				return [name, rest.join('=')];
			}),
	);
	if (!options.database) {
		console.error(
			'usage: node scripts/audit_eurocup_field_turnover.mjs --database=<catalog> [--report=<path>]',
		);
		return 2;
	}
	const report = buildReport(options.database);
	if (options.report) {
		// `wx` refuses to overwrite: an audit artifact is evidence, not a working file.
		fs.writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
	}
	for (const transition of report.transitions) {
		console.log(
			`${transition.from} -> ${transition.to}: carried ${transition.carried} ` +
				`left ${transition.leftField} entered ${transition.enteredField}`,
		);
	}
	console.log(
		`fields ${report.smallestField}..${report.largestField} clubs, ` +
			`${report.distinctClubs} distinct, qualifying captured: ${report.capturesQualifyingRound}`,
	);
	return 0;
}

if (process.argv[1] && process.argv[1].endsWith('audit_eurocup_field_turnover.mjs')) {
	process.exitCode = main();
}
