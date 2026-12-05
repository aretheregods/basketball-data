/**
 * @file classify_nbl_rule_excess.mjs
 * @description Counts which possession-ending actions NBL's counting rule charges
 * that the provider's box formula cannot see.
 *
 * The fixture-box audit measured the candidate counting about two possessions per
 * team more than `FGA + 0.44 FTA - OREB + TOV`. This script observes every
 * charge (the counter now reports why it closed a possession) and attributes the
 * excess by ending action:
 *
 *   made field goal        1 in the rule, 1 attempt in the formula        -> 0
 *   missed field goal      1 in the rule, 1 attempt - rebound             -> 0
 *   turnover               1 in the rule, 1 turnover in the formula         -> 0
 *   made final free throw  1 in the rule, 0.44 per attempt in the formula  -> 1 - 0.44 n
 *   violation              1 in the rule, inside the turnover column        -> 0
 *   period end             1 in the rule, nothing in the formula            -> 1
 *
 * `period-end` is charged even when the possession had already been closed by a
 * miss, so its excess is an upper bound rather than an exact share.
 *
 * Read-only. Usage:
 *   node scripts/classify_nbl_rule_excess.mjs \
 *     [--database-root=data/SQL] [--out=../docs/analysis-audits/nbl-rule-excess-2026-12-05.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import { crosswalkProviderEvents } from '../src/utils/provider_event_codes.mjs';
import { countComponents, formulaPossessions } from './diagnose_nbl_fixture_box_gap.mjs';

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
 * @description Formula weight a charged possession receives, by ending action.
 * @param {string} kind
 * @param {Record<string, unknown> | undefined} detail
 * @returns {number}
 */
export function formulaWeight(kind, detail) {
	if (kind === 'period-end') return 0; // the formula has no period-end term
	if (kind === 'violation') return 0; // inside the provider's turnover column
	if (kind === 'made-free-throw') return 0.44 * Number(detail?.attempts ?? 1);
	return 1;
}

/**
 * @description Attributes each game's possession excess to the ending action.
 * @param {{databaseRoot?: string}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function classifyExcess({ databaseRoot = 'data/SQL' } = {}) {
	const database = new DatabaseSync(path.join(databaseRoot, 'NBL.sqlite'), { readOnly: true });
	const rows = [];
	try {
		const games = database.prepare(`
			SELECT g.id, g.season_id, g.home_team_id, g.away_team_id
			FROM games g
			JOIN team_game_stats h ON h.game_id = g.id AND h.team_id = g.home_team_id
		`).all();
		const eventRows = database.prepare(`
			SELECT game_id, event_type, sub_type, team_id, player_id, description, period, clock,
				seconds_remaining, home_score, away_score, possession_team_id
			FROM game_play_by_play ORDER BY game_id, period, source_action_id, event_id
		`).all();
		const byGame = new Map();
		for (const row of eventRows) {
			const key = String(row.game_id);
			if (!byGame.has(key)) byGame.set(key, []);
			byGame.get(key).push({ ...row, event_type: String(row.event_type) });
		}
		for (const game of games) {
			const gameId = String(game.id);
			const events = byGame.get(gameId);
			if (!events || events.length === 0) continue;
			const crosswalked = crosswalkProviderEvents(events, 'nbl');
			const teams = [
				{ teamId: String(game.home_team_id) },
				{ teamId: String(game.away_team_id) },
			];
			const counts = { [teams[0].teamId]: 0, [teams[1].teamId]: 0 };
			const kinds = {
				[teams[0].teamId]: /** @type {Record<string, number>} */ ({}),
				[teams[1].teamId]: /** @type {Record<string, number>} */ ({}),
			};
			const formulaWeightTotal = { [teams[0].teamId]: 0, [teams[1].teamId]: 0 };
			const creditByKind = { [teams[0].teamId]: /** @type {Record<string, number>} */ ({}), [teams[1].teamId]: /** @type {Record<string, number>} */ ({}) };
			const result = countNbaPossessions(crosswalked.events, {
				homeTeamId: teams[0].teamId, awayTeamId: teams[1].teamId,
			}, {
				onCharge: (teamId, kind, detail) => {
					if (!(teamId in counts)) return;
					counts[teamId] += 1;
					kinds[teamId][kind] = (kinds[teamId][kind] || 0) + 1;
					const weight = formulaWeight(kind, detail);
					formulaWeightTotal[teamId] += weight;
					creditByKind[teamId][kind] = (creditByKind[teamId][kind] || 0) + weight;
				},
			});
			for (const team of teams) {
				const components = countComponents(crosswalked.events, team.teamId);
				const ruleExcess = Number((counts[team.teamId] - formulaPossessions(components)).toFixed(2));
				rows.push({
					season: String(game.season_id),
					teamId: team.teamId,
					candidate: counts[team.teamId],
					formulaCredit: Number(formulaWeightTotal[team.teamId].toFixed(2)),
					ruleExcess,
					unresolved: result.unresolved,
					kinds: kinds[team.teamId],
					excessByKind: Object.fromEntries(Object.entries(kinds[team.teamId]).map(([kind, count]) => [kind, Number((count - (creditByKind[team.teamId][kind] || 0)).toFixed(2))])),
				});
			}
		}
	} finally {
		database.close();
	}
	const kindsSeen = [...new Set(rows.flatMap((row) => Object.keys(row.kinds)))].sort();
	const mean = (values) => (values.length === 0 ? 0 : Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(3)));
	const summary = kindsSeen.map((kind) => {
		const shares = rows.map((row) => row.kinds[kind] || 0);
		return {
			kind,
			charges: shares.reduce((a, b) => a + b, 0),
			chargesPerTeamGame: mean(shares),
			excessPerTeamGame: mean(rows.map((row) => row.excessByKind[kind] || 0)),
			formulaWeight: kind === 'made-free-throw' ? '0.44 per attempt' : '1',
		};
	});
	const identityResidual = rows.map((row) => row.ruleExcess - (row.candidate - row.formulaCredit));
	return {
		generatedAt: new Date().toISOString(),
		teamGames: rows.length,
		ruleExcess: mean(rows.map((row) => row.ruleExcess)),
		candidateMinusFormulaCredit: mean(rows.map((row) => row.candidate - row.formulaCredit)),
		identityResidualMean: mean(identityResidual),
		identityResidualAbsoluteMean: mean(identityResidual.map(Math.abs)),
		kinds: summary,
		seasons: [...new Set(rows.map((row) => row.season))].sort().map((season) => {
			const subset = rows.filter((row) => row.season === season);
			return {
				season,
				teamGames: subset.length,
				ruleExcess: mean(subset.map((row) => row.ruleExcess)),
				freeThrowChargesPerTeamGame: mean(subset.map((row) => row.kinds['made-free-throw'] || 0)),
				periodEndChargesPerTeamGame: mean(subset.map((row) => row.kinds['period-end'] || 0)),
			};
		}),
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const args = process.argv.slice(2);
	const report = await classifyExcess({ databaseRoot: arg(args, 'database-root') || 'data/SQL' });
	console.log(JSON.stringify({ ...report, seasons: undefined }, null, 1));
	for (const season of report.seasons) console.log(JSON.stringify(season));
	const out = arg(args, 'out');
	if (out) {
		await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'w' });
		console.log(`Report written to ${out}`);
	}
}
