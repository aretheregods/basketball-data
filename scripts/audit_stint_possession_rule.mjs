/**
 * @file audit_stint_possession_rule.mjs
 * @description Shows whether a catalog's stored stint possessions subtract
 * offensive rebounds, by scoring them against both box formulas.
 *
 * RAPM weights each stint by its `possessions` value, so a stint series that
 * omits the offensive-rebound deduction is systematically too large. The
 * 2026-11-30 NBA note measured exactly that defect (stored stint totals 24.411
 * above the paired box estimate). The transformer now infers offensive rebounds
 * only from exact counter increments, so this audit scores the stored stints
 * against the formula with the deduction and against the same formula without
 * it: the smaller error names the rule the rows actually carry.
 *
 * It reads only; no stint, game or box row is written.
 *
 * Usage:
 *   node scripts/audit_stint_possession_rule.mjs \
 *     [--database=data/SQL/NBA.sqlite] \
 *     [--out=../docs/analysis-audits/nba-stint-possession-rule.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_DATABASE = 'data/SQL/NBA.sqlite';

/**
 * @description Parses `--name=value` pairs from the command line.
 * @param {string[]} argv - `process.argv.slice(2)`.
 * @returns {Record<string, string>} Flag values by name.
 */
export function parseFlags(argv) {
	/** @type {Record<string, string>} */
	const flags = {};
	for (const arg of argv) {
		const match = arg.match(/^--([^=]+)=(.*)$/);
		if (match) flags[match[1]] = match[2];
	}
	return flags;
}

/**
 * @description Computes per-game absolute differences between the stored stint
 * possession total and each box formula.
 * @param {string} databasePath - Catalog path.
 * @returns {{games: number, withOrebDeduction: ReturnType<typeof summarise>, withoutOrebDeduction: ReturnType<typeof summarise>, bySeason: Array<Record<string, unknown>>}} Comparison.
 */
export function auditStintPossessionRule(databasePath) {
	const db = new DatabaseSync(path.resolve(databasePath), { readOnly: true });
	try {
		const rows = db.prepare(`
			SELECT s.game_id AS game_id,
				MAX(g.season_id) AS season_id,
				SUM(s.possessions) AS stored,
				(SELECT SUM(t.fga - t.oreb + t.tov + 0.44 * t.fta)
					FROM team_game_stats t WHERE t.game_id = s.game_id) AS withDeduction,
				(SELECT SUM(t.fga + t.tov + 0.44 * t.fta)
					FROM team_game_stats t WHERE t.game_id = s.game_id) AS withoutDeduction
			FROM game_stints s
			JOIN games g ON g.id = s.game_id
			WHERE s.duration_seconds > 0
			GROUP BY s.game_id
			ORDER BY s.game_id
		`).all();
		const scored = rows.filter((row) => row.withDeduction !== null && row.stored !== null);
		const withDeduction = scored.map((row) => Math.abs(Number(row.stored) - Number(row.withDeduction)));
		const withoutDeduction = scored.map((row) => Math.abs(Number(row.stored) - Number(row.withoutDeduction)));
		const bySeason = [];
		for (const season of [...new Set(scored.map((row) => String(row.season_id)))].sort()) {
			const seasonRows = scored.filter((row) => String(row.season_id) === season);
			bySeason.push({
				season,
				games: seasonRows.length,
				withOrebDeductionMae: summarise(seasonRows
					.map((row) => Math.abs(Number(row.stored) - Number(row.withDeduction)))).mae,
				withoutOrebDeductionMae: summarise(seasonRows
					.map((row) => Math.abs(Number(row.stored) - Number(row.withoutDeduction)))).mae,
			});
		}
		const withSummary = summarise(withDeduction);
		const withoutSummary = summarise(withoutDeduction);
		return {
			games: scored.length,
			withOrebDeduction: withSummary,
			withoutOrebDeduction: withoutSummary,
			bySeason,
		};
	} finally {
		db.close();
	}
}

/**
 * @description Summarises a list of absolute differences.
 * @param {number[]} differences - Absolute differences.
 * @returns {{count: number, mae: number, median: number, p95: number, maxAbsolute: number}} Summary.
 */
export function summarise(differences) {
	const count = differences.length;
	if (!count) return { count: 0, mae: 0, median: 0, p95: 0, maxAbsolute: 0 };
	const sorted = [...differences].sort((a, b) => a - b);
	const round = (value) => Math.round(value * 1000) / 1000;
	const middle = sorted.length % 2
		? sorted[Math.floor(sorted.length / 2)]
		: (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
	const p95Index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
	return {
		count,
		mae: round(sorted.reduce((sum, value) => sum + value, 0) / count),
		median: round(middle),
		p95: round(sorted[p95Index]),
		maxAbsolute: round(sorted[sorted.length - 1]),
	};
}

/**
 * @description Names the rule the stored stints carry.
 * @param {ReturnType<typeof auditStintPossessionRule>} audit - Measured comparison.
 * @returns {{subtractsOffensiveRebounds: boolean|null, reason: string|null}} Verdict.
 */
export function stintRuleVerdict(audit) {
	const withDeduction = audit.withOrebDeduction.mae;
	const withoutDeduction = audit.withoutOrebDeduction.mae;
	if (!audit.games) return { subtractsOffensiveRebounds: null, reason: 'No game has both stint and box rows.' };
	if (Math.abs(withDeduction - withoutDeduction) < 0.05) {
		return {
			subtractsOffensiveRebounds: null,
			reason: 'Both formulas score equally, so these rows cannot distinguish the rule: the games carry no offensive rebounds.',
		};
	}
	return {
		subtractsOffensiveRebounds: withDeduction < withoutDeduction,
		reason: null,
	};
}

const args = process.argv.slice(2);
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
	const flags = parseFlags(args);
	const audit = auditStintPossessionRule(flags.database || DEFAULT_DATABASE);
	const report = {
		audit: 'stint-possession-rule',
		generatedAt: new Date().toISOString(),
		database: flags.database || DEFAULT_DATABASE,
		...audit,
		verdict: stintRuleVerdict(audit),
		interpretation: 'The smaller error names the rule the stored rows carry. The box formula is an '
			+ 'estimate of the same quantity, so this identifies an implementation defect, not possession truth.',
	};
	console.log(JSON.stringify({ ...report, bySeason: undefined }, null, 2));
	if (flags.out) {
		await fs.mkdir(path.dirname(flags.out), { recursive: true });
		await fs.writeFile(flags.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
		console.log(`Report written to ${flags.out}`);
	}
}
