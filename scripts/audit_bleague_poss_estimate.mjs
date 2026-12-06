/**
 * @file audit_bleague_poss_estimate.mjs
 * @description Measures what B.League's published `poss` is: the average of the
 * two sides' box formulas, one side's formula, or a separate provider figure.
 *
 * `team_game_stats.provider_metrics.poss` is one number per team row and the
 * same number for both sides of a game (`shared_game_estimate`). It is compared
 * with the box formula `FGA + 0.44 FTA - OREB + TOV` on the same row, on the
 * other side, on the average of the two, on the minimum and the maximum, and on
 * the average of the two teams' totals. A formula the provider publishes would
 * match to rounding; an estimate would not. A coefficient scan shows whether any
 * free-throw weight reproduces it from the same row.
 *
 * Read-only. Usage:
 *   node scripts/audit_bleague_poss_estimate.mjs \
 *     [--database-root=data/SQL] [--out=../docs/analysis-audits/bleague-poss-estimate-2026-12-05.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_DATABASE_ROOT = 'data/SQL';

/**
 * @description The box formula with a chosen free-throw weight, which is what
 * the coefficient scan varies.
 * @param {{fga: number, fta: number, oreb: number, tov: number}} counts
 * @param {number} coefficient
 * @returns {number}
 */
export function formulaWithCoefficient(counts, coefficient) {
	return Number((counts.fga + (coefficient * counts.fta) - counts.oreb + counts.tov).toFixed(4));
}

/**
 * @description The box formula the candidate is scored against.
 * @param {{fga: number, fta: number, oreb: number, tov: number}} counts
 * @returns {number}
 */
export function boxFormula(counts) {
	return formulaWithCoefficient(counts, 0.44);
}

/**
 * @description Reads a `--name=value` argument.
 * @param {string[]} args
 * @param {string} name
 * @returns {string | undefined}
 */
function arg(args, name) {
	const prefix = `--${name}=`;
	return args.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

/**
 * @description Compares `poss` with every candidate formula on the same rows.
 * @param {{databaseRoot?: string}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function auditPossEstimate({ databaseRoot = DEFAULT_DATABASE_ROOT } = {}) {
	const database = new DatabaseSync(path.join(databaseRoot, 'BLEAGUE.sqlite'), { readOnly: true });
	/** @type {Array<{season: string, poss: number, counts: {fga: number, fta: number, oreb: number, tov: number}, own: number, other: number, minimum: number, maximum: number, mean: number, meanTotal: number}>} */
	const rows = [];
	let identicalSides = 0;
	try {
		const seasons = new Map();
		for (const game of database.prepare('SELECT id, season_id FROM games').all()) {
			seasons.set(String(game.id), String(game.season_id));
		}
		const byGame = new Map();
		for (const row of database.prepare('SELECT game_id, team_id, provider_metrics FROM team_game_stats').all()) {
			let metrics;
			try {
				metrics = row.provider_metrics == null ? null : JSON.parse(String(row.provider_metrics));
			} catch {
				metrics = null;
			}
			if (!metrics || typeof metrics.poss !== 'number' || !metrics.teamCounts) continue;
			const key = String(row.game_id);
			if (!byGame.has(key)) byGame.set(key, []);
			byGame.get(key).push({
				teamId: String(row.team_id),
				poss: metrics.poss,
				counts: {
					fga: Number(metrics.teamCounts.fga || 0),
					fta: Number(metrics.teamCounts.fta || 0),
					oreb: Number(metrics.teamCounts.oreb || 0),
					tov: Number(metrics.teamCounts.tov || 0),
				},
			});
		}
		for (const [gameId, sides] of byGame) {
			if (sides.length !== 2) continue;
			const values = sides.map((side) => boxFormula(side.counts));
			const totalCounts = {
				fga: sides[0].counts.fga + sides[1].counts.fga,
				fta: sides[0].counts.fta + sides[1].counts.fta,
				oreb: sides[0].counts.oreb + sides[1].counts.oreb,
				tov: sides[0].counts.tov + sides[1].counts.tov,
			};
			if (Math.abs(sides[0].poss - sides[1].poss) < 1e-9) identicalSides += 1;
			for (const [index, side] of sides.entries()) {
				rows.push({
					season: seasons.get(gameId) || 'unknown',
					poss: side.poss,
					counts: side.counts,
					own: values[index],
					other: values[1 - index],
					minimum: Math.min(values[0], values[1]),
					maximum: Math.max(values[0], values[1]),
					mean: (values[0] + values[1]) / 2,
					meanTotal: boxFormula(totalCounts) / 2,
				});
			}
		}
	} finally {
		database.close();
	}
	const mean = (values) => Number((values.reduce((total, value) => total + value, 0) / Math.max(1, values.length)).toFixed(3));
	const meanAbsolute = (values) => mean(values.map((value) => Math.abs(value)));
	const share = (values, tolerance) => Number((values.filter((value) => Math.abs(value) <= tolerance).length / Math.max(1, values.length)).toFixed(4));
	const hypotheses = ['own', 'other', 'minimum', 'maximum', 'mean', 'meanTotal'];
	const comparisons = Object.fromEntries(hypotheses.map((hypothesis) => {
		const differences = rows.map((row) => row.poss - row[hypothesis]);
		return [hypothesis, {
			bias: mean(differences),
			mae: meanAbsolute(differences),
			maxAbsolute: Number(Math.max(...differences.map(Math.abs)).toFixed(2)),
			withinHalfPossession: share(differences, 0.5),
			withinOneTenth: share(differences, 0.1),
			withinRounding: share(differences, 0.01),
		}];
	}));
	// No free-throw coefficient reproduces `poss` from the same row's counts.
	const coefficientScan = [0.35, 0.4, 0.44, 0.45, 0.475, 0.5].map((coefficient) => {
		const differences = rows.map((row) => row.poss - formulaWithCoefficient(row.counts, coefficient));
		return { coefficient, bias: mean(differences), mae: meanAbsolute(differences) };
	});
	return {
		generatedAt: new Date().toISOString(),
		league: 'BLEAGUE',
		reference: 'team_game_stats.provider_metrics.poss (possScope shared_game_estimate)',
		games: rows.length / 2,
		sides: rows.length,
		identicalSides,
		comparisons,
		coefficientScan,
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const args = process.argv.slice(2);
	const report = await auditPossEstimate({ databaseRoot: arg(args, 'database-root') || DEFAULT_DATABASE_ROOT });
	console.log(JSON.stringify(report, null, 1));
	const out = arg(args, 'out');
	if (out) {
		await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'w' });
		console.log(`Report written to ${out}`);
	}
}
