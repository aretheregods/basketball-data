/**
 * @file diagnose_bleague_possession_gap.mjs
 * @description Explains B.League's possession count against the provider's own
 * published figure now that the crosswalk derives its free-throw ordinal.
 *
 * The fixture-box audit measures the candidate against
 * `team_game_stats.provider_metrics.poss`. That difference splits exactly into
 * three parts, per side:
 *
 *   1. ruleExcess     = candidate minus the box formula applied to the *same*
 *                       crosswalked events. This is what the counting rule
 *                       charges that the formula cannot see.
 *   2. feedDifference = that formula minus the same formula on the provider's
 *                       own declared `teamCounts`. This is the crosswalk's
 *                       component loss, not a rule.
 *   3. estimateOffset = that declared formula minus `poss`. `poss` is a
 *                       provider-published `shared_game_estimate` and not the
 *                       per-team box formula, so it sits away from its own box.
 *
 * `crosswalkProviderEvents` derives B.League's free-throw ordinal from each
 * trip's own consecutive attempts, because the feed states none in any row or
 * field. This run records what that produced: the charge kinds, the trips left
 * unnumbered (one attempt, where the feed states no cause), and the components
 * the feed and the fixture box still disagree on.
 *
 * Read-only. Usage:
 *   node scripts/diagnose_bleague_possession_gap.mjs \
 *     [--database-root=data/SQL] [--out=../docs/analysis-audits/bleague-possession-gap-2026-12-05.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import { crosswalkProviderEvents, freeThrowTrips } from '../src/utils/provider_event_codes.mjs';
import { countComponents, formulaPossessions } from '../src/utils/possession_box_formula.mjs';

const DEFAULT_DATABASE_ROOT = 'data/SQL';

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
 * @description Counts how many stored free-throw rows state an ordinal.
 * @param {Array<Record<string, unknown>>} events - Stored events in provider order.
 * @returns {number}
 */
export function freeThrowRowsWithOrdinal(events) {
	let count = 0;
	for (const event of events) {
		const type = String(event.event_type == null ? '' : event.event_type).trim();
		if (type !== 'FTM' && type !== 'FTA') continue;
		if (/(\d+)\s+of\s+(\d+)/i.test(String(event.description == null ? '' : event.description))) count += 1;
	}
	return count;
}

/**
 * @description Derives the shared game possession count from each game's box:
 * the average of the two sides' own formulas. `poss` is a provider-published
 * `shared_game_estimate` and sits 1.085 below this average, so the derived
 * value is the count the box itself states rather than an estimate.
 * @param {number[]} declaredFormulas - Both sides' box formulas.
 * @returns {number|null} Shared value, or null when a side is missing.
 */
export function deriveSharedPossession(declaredFormulas) {
	if (declaredFormulas.length !== 2) return null;
	return Number(((declaredFormulas[0] + declaredFormulas[1]) / 2).toFixed(3));
}

/**
 * @description Splits the candidate's gap against `poss` and attributes it.
 * @param {{databaseRoot?: string}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function diagnoseBleagueGap({ databaseRoot = DEFAULT_DATABASE_ROOT } = {}) {
	const database = new DatabaseSync(path.join(databaseRoot, 'BLEAGUE.sqlite'), { readOnly: true });
	/** @type {Array<Record<string, number | string>>} */
	const rows = [];
	let freeThrowRowsWithOrdinalTotal = 0;
	try {
		// The provider figure is per team row, so the population is every game
		// with events; a game joined to its own stats rows drops games whose
		// team ids differ from the catalog and would change the measured set.
		const games = database.prepare(`
			SELECT g.id, g.season_id, g.home_team_id, g.away_team_id
			FROM games g
			ORDER BY g.id
		`).all();
		const declared = new Map();
		for (const row of database.prepare('SELECT game_id, team_id, provider_metrics FROM team_game_stats').all()) {
			let metrics;
			try {
				metrics = row.provider_metrics == null ? null : JSON.parse(String(row.provider_metrics));
			} catch {
				metrics = null;
			}
			if (!metrics || typeof metrics.poss !== 'number' || !metrics.teamCounts) continue;
			declared.set(`${row.game_id}|${row.team_id}`, { poss: metrics.poss, counts: metrics.teamCounts });
		}
		const eventRows = database.prepare(`
			SELECT game_id, event_type, sub_type, team_id, player_id, description, period, clock,
				seconds_remaining, home_score, away_score
			FROM game_play_by_play ORDER BY game_id, period, source_action_id, event_id
		`).all();
		const eventsByGame = new Map();
		for (const row of eventRows) {
			const key = String(row.game_id);
			if (!eventsByGame.has(key)) eventsByGame.set(key, []);
			eventsByGame.get(key).push({ ...row, event_type: String(row.event_type) });
			freeThrowRowsWithOrdinalTotal += freeThrowRowsWithOrdinal([row]);
		}
		for (const game of games) {
			const gameId = String(game.id);
			const events = eventsByGame.get(gameId);
			if (!events || events.length === 0) continue;
			const teams = [
				{ teamId: String(game.home_team_id) },
				{ teamId: String(game.away_team_id) },
			];
			const crosswalked = crosswalkProviderEvents(events, 'bleague');
			/** @type {Record<string, Record<string, number>>} */
			const charges = { [teams[0].teamId]: {}, [teams[1].teamId]: {} };
			const counts = countNbaPossessions(crosswalked.events, {
				homeTeamId: teams[0].teamId,
				awayTeamId: teams[1].teamId,
			}, {
				onCharge: (teamId, kind) => {
					if (!(teamId in charges)) return;
					charges[teamId][kind] = (charges[teamId][kind] || 0) + 1;
				},
			});
			const trips = freeThrowTrips(events);
			/** @type {Array<{row: Record<string, unknown>, declaredFormula: number}>} */
			const evaluated = [];
			for (const [index, team] of teams.entries()) {
				const reference = declared.get(`${gameId}|${team.teamId}`);
				if (!reference) continue;
				const components = countComponents(crosswalked.events, team.teamId);
				const candidate = index === 0 ? counts.home : counts.away;
				const declaredComponents = {
					fga: Number(reference.counts.fga || 0),
					fta: Number(reference.counts.fta || 0),
					oreb: Number(reference.counts.oreb || 0),
					tov: Number(reference.counts.tov || 0),
				};
				const eventFormula = formulaPossessions(components);
				const declaredFormula = formulaPossessions(declaredComponents);
				const teamTrips = trips.filter((trip) => trip.teamId === team.teamId);
				const madeTrips = teamTrips.filter((trip) => String(trip.rows[trip.rows.length - 1].event_type) === 'FTM').length;
				const missedTrips = teamTrips.length - madeTrips;
				evaluated.push({ declaredFormula, row: {
					season: String(game.season_id),
					teamId: team.teamId,
					candidate,
					eventFormula,
					declaredFormula,
					poss: Number(reference.poss),
					ruleExcess: Number((candidate - eventFormula).toFixed(3)),
					feedDifference: Number((eventFormula - declaredFormula).toFixed(3)),
					estimateOffset: Number((declaredFormula - reference.poss).toFixed(3)),
					gap: Number((candidate - reference.poss).toFixed(3)),
					components,
					declaredComponents,
					trips: teamTrips.length,
					madeTrips,
					missedTrips,
					unnumberedTrips: teamTrips.filter((trip) => trip.rows.length < 2).length,
					charges: charges[team.teamId],
				} });
			}
			for (const entry of evaluated) rows.push(entry.row);
			// A side with no declared row still keeps its provider score; only a
			// game with both sides has a box to average, so the derived
			// reference is recorded where it exists and counted where it does.
			if (evaluated.length !== 2) continue;
			const derivedSharedPoss = deriveSharedPossession(evaluated.map((entry) => entry.declaredFormula));
			if (derivedSharedPoss === null) continue;
			for (const entry of evaluated) {
				entry.row.derivedSharedPoss = derivedSharedPoss;
				entry.row.resolvedGap = Number((Number(entry.row.candidate) - derivedSharedPoss).toFixed(3));
			}
		}
	} finally {
		database.close();
	}
	const mean = (values) => (values.length === 0 ? 0 : Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(3)));
	const meanAbsolute = (values) => mean(values.map((value) => Math.abs(value)));
	const withinOne = (values) => (values.length === 0 ? 0 : Number((values.filter((value) => Math.abs(value) <= 1).length / values.length).toFixed(4)));
	const maxAbsolute = (values) => (values.length === 0 ? 0 : Number(Math.max(...values.map(Math.abs)).toFixed(2)));
	const meanKind = (kind) => mean(rows.map((row) => Number(row.charges[kind] || 0)));
	const resolved = (subset) => subset.filter((row) => Number.isFinite(row.resolvedGap));
	const summary = (subset) => ({
		teamGames: subset.length,
		resolvedTeamGames: resolved(subset).length,
		candidate: mean(subset.map((row) => row.candidate)),
		poss: mean(subset.map((row) => row.poss)),
		gap: mean(subset.map((row) => row.gap)),
		ruleExcess: mean(subset.map((row) => row.ruleExcess)),
		feedDifference: mean(subset.map((row) => row.feedDifference)),
		estimateOffset: mean(subset.map((row) => row.estimateOffset)),
		derivedSharedPoss: mean(resolved(subset).map((row) => row.derivedSharedPoss)),
		resolvedGap: mean(resolved(subset).map((row) => row.resolvedGap)),
		madeFreeThrowChargesPerTeamGame: mean(subset.map((row) => Number(row.charges['made-free-throw'] || 0))),
		periodEndChargesPerTeamGame: mean(subset.map((row) => Number(row.charges['period-end'] || 0))),
	});
	const trips = rows.reduce((total, row) => total + row.trips, 0);
	return {
		generatedAt: new Date().toISOString(),
		league: 'BLEAGUE',
		identity: 'gap = ruleExcess + feedDifference + estimateOffset',
		reference: 'team_game_stats.provider_metrics.poss (provider-published shared_game_estimate); resolved reference is the average of both sides\' box formulas',
		...summary(rows),
		meanAbsolute: {
			ruleExcess: meanAbsolute(rows.map((row) => row.ruleExcess)),
			feedDifference: meanAbsolute(rows.map((row) => row.feedDifference)),
			estimateOffset: meanAbsolute(rows.map((row) => row.estimateOffset)),
			gap: meanAbsolute(rows.map((row) => row.gap)),
			resolvedGap: meanAbsolute(resolved(rows).map((row) => row.resolvedGap)),
		},
		resolved: {
			teamGames: resolved(rows).length,
			bias: mean(resolved(rows).map((row) => row.resolvedGap)),
			mae: meanAbsolute(resolved(rows).map((row) => row.resolvedGap)),
			withinOne: withinOne(resolved(rows).map((row) => row.resolvedGap)),
			maxAbsolute: maxAbsolute(resolved(rows).map((row) => row.resolvedGap)),
		},
		chargesPerTeamGame: {
			madeFieldGoal: meanKind('made-field-goal'),
			missedFieldGoal: meanKind('missed-field-goal'),
			turnover: meanKind('turnover'),
			madeFreeThrow: meanKind('made-free-throw'),
			periodEnd: meanKind('period-end'),
		},
		freeThrows: {
			trips,
			madeTrips: rows.reduce((total, row) => total + row.madeTrips, 0),
			missedTrips: rows.reduce((total, row) => total + row.missedTrips, 0),
			unnumberedTrips: rows.reduce((total, row) => total + row.unnumberedTrips, 0),
			madeFreeThrowCharges: rows.reduce((total, row) => total + Number(row.charges['made-free-throw'] || 0), 0),
			rowsWithOrdinal: freeThrowRowsWithOrdinalTotal,
		},
		components: {
			eventFga: mean(rows.map((row) => row.components.fga)),
			declaredFga: mean(rows.map((row) => row.declaredComponents.fga)),
			eventFta: mean(rows.map((row) => row.components.fta)),
			declaredFta: mean(rows.map((row) => row.declaredComponents.fta)),
			eventOreb: mean(rows.map((row) => row.components.oreb)),
			declaredOreb: mean(rows.map((row) => row.declaredComponents.oreb)),
			eventTov: mean(rows.map((row) => row.components.tov)),
			declaredTov: mean(rows.map((row) => row.declaredComponents.tov)),
		},
		seasons: [...new Set(rows.map((row) => row.season))].sort().map((season) => ({
			season,
			...summary(rows.filter((row) => row.season === season)),
		})),
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const args = process.argv.slice(2);
	const report = await diagnoseBleagueGap({ databaseRoot: arg(args, 'database-root') || DEFAULT_DATABASE_ROOT });
	console.log(JSON.stringify({ ...report, seasons: undefined }, null, 1));
	for (const season of report.seasons) console.log(JSON.stringify(season));
	const out = arg(args, 'out');
	if (out) {
		await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'w' });
		console.log(`Report written to ${out}`);
	}
}
