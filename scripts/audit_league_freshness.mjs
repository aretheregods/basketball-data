#!/usr/bin/env node
/**
 * Measures whether a league's catalog carries the results it should by now.
 *
 * The product symptom this exists for: every league kept showing its last archived
 * scores while newer games existed upstream. Nothing failed, because a catalog full of
 * `scheduled` rows with null scores is a perfectly valid catalog. This turns that into a
 * number and, with `--enforce`, a non-zero exit.
 *
 * Thresholds are declared here, before any measurement, and are deliberately generous:
 * a game is only "unresolved" when its tip-off is far enough in the past that the result
 * should exist regardless of provider latency.
 *
 * Usage:
 *   node scripts/audit_league_freshness.mjs [--only=NBA,EUROLEAGUE] [--now=ISO]
 *     [--enforce] [--out=docs/analysis-audits/league-freshness.json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');

/** A game that tipped off longer ago than this must have left `scheduled`. */
export const MAX_UNRESOLVED_HOURS = 12;

/** An active league must have produced a final this recently. */
export const MAX_FINAL_AGE_DAYS = 3;

/** The window that decides whether a league is in season at all. */
export const ACTIVE_WINDOW_DAYS = 7;

/**
 * @description Reads a `--name=value` argument, accepting `--name value` too.
 * @param {string} name - Argument name without dashes.
 * @returns {string | undefined} Argument value.
 */
function arg(name) {
	const prefix = `--${name}=`;
	const argv = process.argv.slice(2);
	const index = argv.findIndex((value) => value === `--${name}` || value.startsWith(prefix));
	if (index === -1) return undefined;
	return argv[index].startsWith(prefix) ? argv[index].slice(prefix.length) : argv[index + 1];
}

/**
 * @description Audits one league catalog.
 * @param {{databasePath: string, code: string, now: Date,
 *   maxUnresolvedHours?: number, maxFinalAgeDays?: number, activeWindowDays?: number}} options
 * @returns {{code: string, present: boolean, metrics: Record<string, number | string | null>, violations: string[]}}
 */
export function auditLeague({
	databasePath,
	code,
	now,
	maxUnresolvedHours = MAX_UNRESOLVED_HOURS,
	maxFinalAgeDays = MAX_FINAL_AGE_DAYS,
	activeWindowDays = ACTIVE_WINDOW_DAYS,
}) {
	if (!fs.existsSync(databasePath)) {
		return { code, present: false, metrics: {}, violations: [`${code}: catalog is missing at ${databasePath}`] };
	}
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const day = (date) => date.toISOString().slice(0, 10);
		const nowIso = now.toISOString();
		const activeFrom = day(new Date(now.getTime() - activeWindowDays * 86_400_000));
		const finalCutoff = day(new Date(now.getTime() - maxFinalAgeDays * 86_400_000));
		const unresolvedCutoff = new Date(now.getTime() - maxUnresolvedHours * 3_600_000).toISOString();
		const one = (sql, ...params) => db.prepare(sql).get(...params);

		const latestGameDate = one("SELECT MAX(substr(game_date,1,10)) AS v FROM games")?.v ?? null;
		const latestFinalDate = one(
			"SELECT MAX(substr(game_date,1,10)) AS v FROM games WHERE game_state='final' AND home_score IS NOT NULL AND away_score IS NOT NULL",
		)?.v ?? null;
		const gamesInWindow = one("SELECT COUNT(*) AS c FROM games WHERE substr(game_date,1,10) >= ?", activeFrom)?.c ?? 0;
		const finalsInWindow = one(
			"SELECT COUNT(*) AS c FROM games WHERE substr(game_date,1,10) >= ? AND game_state='final'",
			activeFrom,
		)?.c ?? 0;
		const finalsWithoutScores = one(
			"SELECT COUNT(*) AS c FROM games WHERE game_state='final' AND (home_score IS NULL OR away_score IS NULL)",
		)?.c ?? 0;
		// A scheduled game whose tip-off passed long ago means ingestion stopped updating
		// results even though the fixture is in the catalog. The lower bound keeps an old
		// cancelled fixture from failing the check forever: only the active window is judged.
		const unresolvedStarted = one(
			`SELECT COUNT(*) AS c FROM games
			   WHERE game_state='scheduled' AND scheduled_start IS NOT NULL
			     AND scheduled_start <= ? AND scheduled_start >= ?`,
			unresolvedCutoff,
			new Date(now.getTime() - activeWindowDays * 86_400_000).toISOString(),
		)?.c ?? 0;
		const metrics = {
			latest_game_date: latestGameDate,
			latest_final_date: latestFinalDate,
			games_last_window: gamesInWindow,
			finals_last_window: finalsInWindow,
			finals_without_scores: finalsWithoutScores,
			scheduled_past_tipoff: unresolvedStarted,
			active: gamesInWindow > 0 ? 1 : 0,
			generated_at: nowIso,
		};

		const violations = [];
		if (finalsWithoutScores > 0) {
			violations.push(`${code}: ${finalsWithoutScores} final game(s) carry no score`);
		}
		if (unresolvedStarted > 0) {
			violations.push(
				`${code}: ${unresolvedStarted} game(s) tipped off more than ${maxUnresolvedHours}h ago and are still 'scheduled'`,
			);
		}
		if (metrics.active === 1 && (!latestFinalDate || latestFinalDate < finalCutoff)) {
			violations.push(
				`${code}: newest final is ${latestFinalDate ?? 'none'}, older than ${maxFinalAgeDays} days in an active season`,
			);
		}
		return { code, present: true, metrics, violations };
	} finally {
		db.close();
	}
}

/**
 * @description Audits every requested league and writes the report.
 * @returns {{leagues: Array<{code: string, present: boolean, metrics: Record<string, unknown>, violations: string[]}>, passed: boolean}}
 */
function main() {
	const registry = JSON.parse(
		fs.readFileSync(path.resolve(ROOT, '..', 'cloudflare/packages/contracts/src/league-registry.json'), 'utf8'),
	);
	const only = (arg('only') ?? '')
		.split(',')
		.map((code) => code.trim().toUpperCase())
		.filter(Boolean);
	const selected = registry.filter((entry) => !only.length || only.includes(entry.code));
	const now = arg('now') ? new Date(arg('now')) : new Date();
	if (Number.isNaN(now.getTime())) throw new Error(`--now is not a valid date: ${arg('now')}`);

	const leagues = selected.map((entry) => auditLeague({
		databasePath: path.resolve(ROOT, 'data', 'SQL', `${entry.code}.sqlite`),
		code: entry.code,
		now,
	}));
	const violations = leagues.flatMap((league) => league.violations);

	console.log(`Freshness audit at ${now.toISOString()} (active window ${ACTIVE_WINDOW_DAYS}d, ` +
		`final age <= ${MAX_FINAL_AGE_DAYS}d, unresolved tip-off > ${MAX_UNRESOLVED_HOURS}h)`);
	console.log('league        latest    newest final   finals/win  no-score  past-tipoff  active');
	for (const league of leagues) {
		const m = league.metrics;
		console.log(
			[
				league.code.padEnd(13),
				String(m.latest_game_date ?? '-').padEnd(9),
				String(m.latest_final_date ?? '-').padEnd(14),
				String(m.finals_last_window ?? '-').padEnd(11),
				String(m.finals_without_scores ?? '-').padEnd(9),
				String(m.scheduled_past_tipoff ?? '-').padEnd(12),
				String(m.active ?? '-'),
			].join(' '),
		);
	}
	if (violations.length) {
		console.log('\nFindings');
		for (const violation of violations) console.log(`  FAIL ${violation}`);
	} else {
		console.log('\nAll leagues carry the results their schedule implies.');
	}

	const out = arg('out');
	if (out) {
		const target = path.resolve(ROOT, '..', out);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, `${JSON.stringify({
			generatedAt: now.toISOString(),
			thresholds: {
				maxUnresolvedHours: MAX_UNRESOLVED_HOURS,
				maxFinalAgeDays: MAX_FINAL_AGE_DAYS,
				activeWindowDays: ACTIVE_WINDOW_DAYS,
			},
			leagues,
			passed: violations.length === 0,
			violations,
		}, null, 2)}\n`);
		console.log(`Report written to ${target}`);
	}

	const failed = violations.length > 0;
	if (process.argv.includes('--enforce') && failed) {
		console.error('\nFreshness budget breached: a served league is missing results its schedule implies.');
		process.exitCode = 1;
	}
	return { leagues, passed: !failed };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('audit_league_freshness.mjs')) {
	main();
}
