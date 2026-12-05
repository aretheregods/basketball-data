/**
 * @file diagnose_bleague_possession_gap.mjs
 * @description Explains why B.League's crosswalked event stream counts fewer
 * possessions than the provider's own published figure.
 *
 * The fixture-box audit measured the candidate about 4.6 possessions per team
 * below `team_game_stats.provider_metrics.poss`. That difference splits exactly
 * into three parts:
 *
 *   1. ruleExcess     = candidate minus the box formula applied to the *same*
 *                       crosswalked events. This is what the counting rule
 *                       sees or fails to see.
 *   2. feedDifference = that formula minus the same formula on the provider's
 *                       own declared `teamCounts`. This is the crosswalk's
 *                       component loss (a dropped event), not a rule.
 *   3. estimateOffset = that declared formula minus `poss`. `poss` is a
 *                       provider-published `shared_game_estimate`, not the
 *                       per-team box formula, so it sits away from its own box.
 *
 * The rule excess is attributed by ending action through the counter's
 * observation hook, and a counterfactual pass that supplies the free-throw
 * ordinal the rule reads — derived only from each trip's own consecutive
 * attempts — measures how much of the excess is the uncharged made free throw.
 * B.League states its free throws in Japanese with no `N of M` ordinal and no
 * ordinal column, so the production rule must not guess one; the counterfactual
 * is a measurement and never alters a count or a catalog row.
 *
 * Read-only. Usage:
 *   node scripts/diagnose_bleague_possession_gap.mjs \
 *     [--database-root=data/SQL] [--out=../docs/analysis-audits/bleague-possession-gap-2026-12-05.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import { crosswalkProviderEvents } from '../src/utils/provider_event_codes.mjs';
import { countComponents, formulaPossessions } from './diagnose_nbl_fixture_box_gap.mjs';

const DEFAULT_DATABASE_ROOT = 'data/SQL';

/**
 * @description Stored event types that end a free-throw trip: a shot, a
 * rebound, a turnover or a period boundary means the next free throw belongs to
 * a new trip. A substitution, foul, timeout or bookkeeping row between attempts
 * does not.
 * @type {ReadonlySet<string>}
 */
export const FREE_THROW_TRIP_BREAKS = Object.freeze(new Set([
	'2FGM', '3FGM', '2FGA', '3FGA',
	'ORB', 'DRB', 'TEAM_OREB', 'TEAM_DREB',
	'TOV', 'TEAM_TURNOVER',
	'PERIOD_START', 'PERIOD_END', 'GAME_START', 'GAME_END',
]));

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
 * @description Groups a game's stored events into free-throw trips and reports
 * each trip's attempts. A trip is a run of free throws by one team in one
 * period with no shot, rebound, turnover or period boundary between them.
 * @param {Array<Record<string, unknown>>} events - Stored events in provider order.
 * @returns {Array<{teamId: string, period: number, rows: Array<Record<string, unknown>>}>}
 */
export function freeThrowTrips(events) {
	/** @type {Array<{teamId: string, period: number, rows: Array<Record<string, unknown>>}>} */
	const trips = [];
	/** @type {{teamId: string, period: number, rows: Array<Record<string, unknown>>} | null} */
	let current = null;
	for (const event of events) {
		const type = String(event.event_type ?? '').trim();
		const teamId = event.team_id == null ? null : String(event.team_id);
		if ((type === 'FTM' || type === 'FTA') && teamId) {
			const period = Number(event.period);
			if (!current || current.teamId !== teamId || current.period !== period) {
				current = { teamId, period, rows: [] };
				trips.push(current);
			}
			current.rows.push(event);
			continue;
		}
		if (FREE_THROW_TRIP_BREAKS.has(type)) current = null;
	}
	return trips;
}

/**
 * @description Supplies the free-throw ordinal the counting rule reads, derived
 * only from each trip's own consecutive attempts. This is a counterfactual
 * measurement: the production path never annotates a row this way.
 * @param {Array<Record<string, unknown>>} events - Stored events in provider order.
 * @returns {Array<Record<string, unknown>>} Copied events with an `(N of M)` ordinal.
 */
export function withFreeThrowOrdinals(events) {
	const annotated = new Map();
	for (const trip of freeThrowTrips(events)) {
		trip.rows.forEach((row, index) => {
			annotated.set(row, `${String(row.description ?? '')} (${index + 1} of ${trip.rows.length})`);
		});
	}
	return events.map((event) => (annotated.has(event) ? { ...event, description: annotated.get(event) } : { ...event }));
}

/**
 * @description Counts how many stored free-throw rows already state an ordinal.
 * @param {Array<Record<string, unknown>>} events - Stored events in provider order.
 * @returns {number}
 */
export function freeThrowRowsWithOrdinal(events) {
	let count = 0;
	for (const event of events) {
		const type = String(event.event_type ?? '').trim();
		if (type !== 'FTM' && type !== 'FTA') continue;
		if (/(\d+)\s+of\s+(\d+)/i.test(String(event.description ?? ''))) count += 1;
	}
	return count;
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
			const ordinalStream = crosswalkProviderEvents(withFreeThrowOrdinals(events), 'bleague');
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
			const ordinalCounts = countNbaPossessions(ordinalStream.events, {
				homeTeamId: teams[0].teamId,
				awayTeamId: teams[1].teamId,
			});
			const trips = freeThrowTrips(events);
			for (const [index, team] of teams.entries()) {
				const reference = declared.get(`${gameId}|${team.teamId}`);
				if (!reference) continue;
				const components = countComponents(crosswalked.events, team.teamId);
				const candidate = index === 0 ? counts.home : counts.away;
				const candidateWithOrdinals = index === 0 ? ordinalCounts.home : ordinalCounts.away;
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
				rows.push({
					season: String(game.season_id),
					teamId: team.teamId,
					candidate,
					candidateWithOrdinals,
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
					freeThrowCharges: charges[team.teamId]['made-free-throw'] || 0,
					periodEndCharges: charges[team.teamId]['period-end'] || 0,
					charges: charges[team.teamId],
				});
			}
		}
	} finally {
		database.close();
	}
	const mean = (values) => (values.length === 0 ? 0 : Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(3)));
	const summary = (subset) => ({
		teamGames: subset.length,
		candidate: mean(subset.map((row) => row.candidate)),
		poss: mean(subset.map((row) => row.poss)),
		gap: mean(subset.map((row) => row.gap)),
		ruleExcess: mean(subset.map((row) => row.ruleExcess)),
		feedDifference: mean(subset.map((row) => row.feedDifference)),
		estimateOffset: mean(subset.map((row) => row.estimateOffset)),
		madeFreeThrowChargesPerTeamGame: mean(subset.map((row) => row.freeThrowCharges)),
		periodEndChargesPerTeamGame: mean(subset.map((row) => row.periodEndCharges)),
	});
	const withOrdinals = {
		candidate: mean(rows.map((row) => row.candidateWithOrdinals)),
		ruleExcess: mean(rows.map((row) => row.candidateWithOrdinals - row.eventFormula)),
		recoveredChargesPerTeamGame: mean(rows.map((row) => row.candidateWithOrdinals - row.candidate)),
	};
	const trips = rows.reduce((total, row) => total + row.trips, 0);
	const madeTrips = rows.reduce((total, row) => total + row.madeTrips, 0);
	const missedTrips = rows.reduce((total, row) => total + row.missedTrips, 0);
	return {
		generatedAt: new Date().toISOString(),
		league: 'BLEAGUE',
		identity: 'gap = ruleExcess + feedDifference + estimateOffset',
		reference: 'team_game_stats.provider_metrics.poss (provider-published shared_game_estimate)',
		...summary(rows),
		freeThrows: {
			trips,
			madeTrips,
			missedTrips,
			madeFreeThrowCharges: rows.reduce((total, row) => total + row.freeThrowCharges, 0),
			rowsWithOrdinal: freeThrowRowsWithOrdinalTotal,
		},
		counterfactual: withOrdinals,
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
