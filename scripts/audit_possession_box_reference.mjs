/**
 * @file audit_possession_box_reference.mjs
 * @description Scores every captured league's possession stream against the
 * count its own fixture box states, not a provider-published estimate.
 *
 * B.League's `poss` is a `shared_game_estimate` that sits about one possession
 * below the average of the two sides' box formulas, so scoring against it
 * measured the estimate. The same applies to the leagues whose box is the only
 * reference: the shared value is derived from both sides' own formulas
 * (`FGA + 0.44 FTA - OREB + TOV`), and the crosswalked stream is scored
 * against that. Component agreement is reported first, because a possession
 * difference cannot be read before FGA, FTA, OREB and TOV are compared.
 *
 * The candidate is the shipped possession rule on the crosswalked stream: a made
 * final free throw and a period end each charge a whole possession. It is the
 * same rule the tightened NBL audit replaces, so a league's failure here is a
 * rule/feed boundary, not a derived reference.
 *
 * The same endings are also scored on a count basis (`countBasis`), because the
 * formula credits a rate — 0.44 per free-throw attempt — while the rule charges a
 * count: one per made final trip. The count reference is `FGA + made final trips
 * - OREB + TOV`, with the trips read from the crosswalked stream's own free
 * throws, so a league whose formula and count agree cannot be failing on the
 * free-throw coefficient.
 *
 * Read-only. Usage:
 *   node scripts/audit_possession_box_reference.mjs \
 *     [--database-root=data/SQL] [--out=../docs/analysis-audits/possession-box-reference-2026-12-06.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import { NUMERIC_EVENT_CODES, crosswalkProviderEvents, normaliseNumericEvent } from '../src/utils/provider_event_codes.mjs';
import { countComponents, formulaPossessions } from '../src/utils/possession_box_formula.mjs';
import { deriveSharedPossession } from './diagnose_bleague_possession_gap.mjs';

const DEFAULT_DATABASE_ROOT = 'data/SQL';

/** Acceptance bar for a possession audit against each game's own box. */
export const BOX_REFERENCE_ACCEPTANCE = Object.freeze({
	maxMeanAbsoluteDifference: 2.0,
	minWithinOneShare: 0.9,
});

/** Weights for the tightened possession rule. */
export const BOX_REFERENCE_TIGHTENED_RULE = Object.freeze({
	freeThrowWeightPerAttempt: 0.44,
	periodEndWeight: 0,
});

/**
 * @description Weight a charged possession receives under the tightened rule.
 * @param {string} kind - The ending action reported by the counter.
 * @param {Record<string, unknown> | undefined} detail - Charge detail.
 * @returns {number}
 */
export function tightenedChargeWeight(kind, detail) {
	if (kind === 'period-end') return BOX_REFERENCE_TIGHTENED_RULE.periodEndWeight;
	if (kind === 'made-free-throw') {
		return BOX_REFERENCE_TIGHTENED_RULE.freeThrowWeightPerAttempt * Number(detail?.attempts ?? 1);
	}
	return 1;
}

/**
 * @description Summarises paired differences.
 * @param {Array<{left: number, right: number}>} pairs
 * @returns {{count: number, mae: number, bias: number, withinOne: number, withinOneShare: number, maxAbsolute: number}}
 */
export function summarise(pairs) {
	if (pairs.length === 0) {
		return { count: 0, mae: 0, bias: 0, withinOne: 0, withinOneShare: 0, maxAbsolute: 0 };
	}
	let absolute = 0;
	let signed = 0;
	let withinOne = 0;
	let maximum = 0;
	for (const pair of pairs) {
		const difference = pair.left - pair.right;
		absolute += Math.abs(difference);
		signed += difference;
		if (Math.abs(difference) <= 1) withinOne += 1;
		if (Math.abs(difference) > maximum) maximum = Math.abs(difference);
	}
	return {
		count: pairs.length,
		mae: Number((absolute / pairs.length).toFixed(3)),
		bias: Number((signed / pairs.length).toFixed(3)),
		withinOne,
		withinOneShare: Number((withinOne / pairs.length).toFixed(4)),
		maxAbsolute: Number(maximum.toFixed(2)),
	};
}

/**
 * @description Applies the audit's own bar to a measured summary.
 * @param {{mae: number, withinOneShare: number}} measured
 * @returns {{accepted: boolean, reason: string | null}}
 */
export function evaluateFixtureBoxAcceptance(measured) {
	const { maxMeanAbsoluteDifference, minWithinOneShare } = BOX_REFERENCE_ACCEPTANCE;
	if (measured.mae > maxMeanAbsoluteDifference || measured.withinOneShare < minWithinOneShare) {
		return {
			accepted: false,
			reason: `meanAbsoluteDifference ${measured.mae} (<= ${maxMeanAbsoluteDifference}); withinOnePossessionShare ${measured.withinOneShare} (>= ${minWithinOneShare})`,
		};
	}
	return { accepted: true, reason: null };
}

/**
 * @description Resolves a positional team id (`1` home, `2` away) to the game's
 * own team and leaves a real team id untouched. The 2023 NBL fixture states its
 * team rows that way; the mapping is measured, not assumed (for all 93 games of
 * that season, `1` matches the box's home FGA within one attempt and 0 match
 * reversed).
 * @param {unknown} teamId - Stored team id.
 * @param {string} homeTeamId - Game's home team id.
 * @param {string} awayTeamId - Game's away team id.
 * @returns {unknown} Resolved team id.
 */
export function resolvePositionalTeamId(teamId, homeTeamId, awayTeamId) {
	if (teamId == null) return teamId;
	const value = String(teamId);
	if (value === '1') return homeTeamId;
	if (value === '2') return awayTeamId;
	return value;
}

/**
 * @description The captured leagues and their catalog keys. The database file is
 * the uppercase league name and the crosswalk key is the catalog name.
 * @type {ReadonlyArray<{database: string, catalog: string, label: string}>}
 */
export const POSSESSION_LEAGUES = Object.freeze([
	{ database: 'NBA', catalog: 'nba', label: 'NBA' },
	{ database: 'WNBA', catalog: 'wnba', label: 'WNBA' },
	{ database: 'BLEAGUE', catalog: 'bleague', label: 'B.League' },
	{ database: 'EUROLEAGUE', catalog: 'euroleague', label: 'EuroLeague' },
	{ database: 'EUROCUP', catalog: 'eurocup', label: 'EuroCup' },
	{ database: 'BNXT', catalog: 'bnxt', label: 'BNXT' },
	{ database: 'KORISLIIGA', catalog: 'korisliiga', label: 'Korisliiga' },
	{ database: 'CBA', catalog: 'cba', label: 'CBA' },
]);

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
 * @description Scores one league against its box-derived shared possession.
 * @param {{databaseRoot?: string, league?: {database: string, catalog: string, label: string}}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function auditLeague({ databaseRoot = DEFAULT_DATABASE_ROOT, league = POSSESSION_LEAGUES[0] } = {}) {
	/** @type {Array<{season: string, candidate: number, eventFormula: number, boxFormula: number, derived: number, countReference: number, countDerived: number | null, components: Record<string, number>, boxComponents: Record<string, number>}>} */
	const rows = [];
	let skippedNoRows = 0;
	let totalEvents = 0;
	let joinedEvents = 0;
	let offensiveFoulTotal = 0;
	let madeTripTotal = 0;
	let madeTripSides = 0;
	/** @type {Record<string, number>} */
	const ignoredByType = {};
	const database = new DatabaseSync(path.join(databaseRoot, `${league.database}.sqlite`), { readOnly: true });
	try {
		const games = database.prepare(`
			SELECT g.id, g.season_id, g.home_team_id, g.away_team_id
			FROM games g
			JOIN team_game_stats h ON h.game_id = g.id AND h.team_id = g.home_team_id
			JOIN team_game_stats a ON a.game_id = g.id AND a.team_id = g.away_team_id
			ORDER BY g.season_id, g.id
		`).all();
		/** @type {Map<string, Map<string, Record<string, number>>>} */
		const statsByGame = new Map();
		for (const row of database.prepare(`
			SELECT game_id, team_id, fga, fta, oreb, tov
			FROM team_game_stats WHERE fga IS NOT NULL
		`).all()) {
			const gameId = String(row.game_id);
			if (!statsByGame.has(gameId)) statsByGame.set(gameId, new Map());
			statsByGame.get(gameId).set(String(row.team_id), {
				fga: Number(row.fga || 0),
				fta: Number(row.fta || 0),
				oreb: Number(row.oreb || 0),
				tov: Number(row.tov || 0),
			});
		}
		/** @type {Map<string, Array<Record<string, unknown>>>} */
		const eventsByGame = new Map();
		for (const row of database.prepare(`
			SELECT game_id, event_type, sub_type, team_id, player_id, period, clock, description
			FROM game_play_by_play ORDER BY game_id, period, source_action_id, event_id
		`).all()) {
			const gameId = String(row.game_id);
			if (!eventsByGame.has(gameId)) eventsByGame.set(gameId, []);
			eventsByGame.get(gameId).push({ ...row, event_type: String(row.event_type) });
		}
		for (const game of games) {
			const gameId = String(game.id);
			const events = eventsByGame.get(gameId);
			const stats = statsByGame.get(gameId);
			if (!events || events.length === 0 || !stats) {
				skippedNoRows += 1;
				continue;
			}
			const teams = [
				{ teamId: String(game.home_team_id) },
				{ teamId: String(game.away_team_id) },
			];
			const boxComponents = teams.map((team) => stats.get(team.teamId));
			if (boxComponents.some((counts) => !counts)) {
				skippedNoRows += 1;
				continue;
			}
			// The 2023 NBL fixture states its team ids positionally (`1` home,
			// `2` away) instead of a team id. The mapping is measured, not
			// guessed: for all 93 games of that season, `1` matches the box's own
			// home FGA within one attempt and 0 match reversed.
			const positional = events.some((event) => event.team_id === '1' || event.team_id === '2');
			const resolved = positional
				? events.map((event) => ({
					...event,
					team_id: resolvePositionalTeamId(event.team_id, teams[0].teamId, teams[1].teamId),
				}))
				: events;
			const crosswalked = crosswalkProviderEvents(resolved, league.catalog);
			for (const ignored of crosswalked.ignored) {
				ignoredByType[ignored.eventType] = (ignoredByType[ignored.eventType] || 0) + 1;
			}
			// The NBA and WNBA store their events as numeric strings (`4.0`),
			// so the string catalog has nothing to map and every row is ignored.
			// A stream that is already numeric is read directly instead of
			// reporting the league as uncrosswalked.
			const isNumeric = (event) => /^\d+(?:\.0+)?$/.test(String(event.event_type == null ? '' : event.event_type).trim());
			// The NBA and WNBA write their rows numerically (`4.0`) and keep the
			// free-throw result and a rebound's kind in the free text, so the rule
			// needs the numeric vocabulary read before it is scored.
			const stored = resolved.every(isNumeric) ? resolved.map(normaliseNumericEvent) : crosswalked.events;
			if (stored.length !== crosswalked.events.length) ignoredByType.storedNumeric = (ignoredByType.storedNumeric || 0) + 1;
			// A league whose event rows carry a different team id space cannot be
			// compared component by component with its box; resolving them is the
			// next step there, and the count is scored only where the ids join.
			const joined = stored.filter((event) => teams.some((team) => event.team_id != null
				&& String(event.team_id) === team.teamId)).length;
			// Period, clock and possession rows state no team, so they cannot be
			// read against a team id; the share counts only the rows that state one.
			const teamStating = stored.filter((event) => event.team_id != null).length;
			totalEvents += teamStating;
			joinedEvents += joined;
			const components = teams.map((team) => countComponents(stored, team.teamId));
			const derived = deriveSharedPossession(boxComponents.map((counts) => formulaPossessions(counts)));
			// The formula credits a rate (0.44 per free-throw attempt) where the rule
			// charges a count (one per made final attempt), so the same endings are
			// also scored against a count the feed itself states: each trip whose
			// final attempt is made. The other three terms are the box's counts.
			// The shared count is read on the crosswalked stream, whose event types
			// are numeric, so the trip boundary is the rule's own: a shot, rebound,
			// turnover or period boundary ends the trip, while a substitution or
			// foul between attempts does not.
			const madeTripsByTeam = new Map();
			/** @type {{teamId: string, period: number, last: Record<string, unknown>} | null} */
			let trip = null;
			const tripBreaks = new Set([1, 2, 4, 5]);
			const closeTrip = () => {
				if (trip && String(trip.last.shot_result) === 'made') {
					madeTripsByTeam.set(trip.teamId, (madeTripsByTeam.get(trip.teamId) || 0) + 1);
				}
				trip = null;
			};
			for (const event of stored) {
				const code = Number(event.event_type);
				const teamId = event.team_id == null ? null : String(event.team_id);
				const period = Number(event.period);
				if (code === NUMERIC_EVENT_CODES.FREE_THROW && teamId) {
					if (!trip || trip.teamId !== teamId || trip.period !== period) {
						closeTrip();
						trip = { teamId, period, last: event };
					} else {
						trip.last = event;
					}
				} else if (trip && (tripBreaks.has(code) || period !== trip.period || teamId !== trip.teamId)) {
					closeTrip();
				}
			}
			closeTrip();
			const countReference = teams.map((team, index) => boxComponents[index].fga
				+ Number(madeTripsByTeam.get(team.teamId) || 0)
				- boxComponents[index].oreb + boxComponents[index].tov);
			const countDerived = deriveSharedPossession(countReference);
			if (countDerived !== null) {
				for (const value of madeTripsByTeam.values()) madeTripTotal += value;
				madeTripSides += 1;
			}
			if (derived === null) {
				skippedNoRows += 1;
				continue;
			}
			/** @type {Record<string, number>} */
			const tightened = { [teams[0].teamId]: 0, [teams[1].teamId]: 0 };
			const counts = countNbaPossessions(stored, {
				homeTeamId: teams[0].teamId,
				awayTeamId: teams[1].teamId,
			}, {
				onCharge: (teamId, kind, detail) => {
					if (!(teamId in tightened)) return;
					tightened[teamId] += tightenedChargeWeight(kind, detail);
				},
			});
			// Offensive fouls are counted from the stored rows: the catalog maps
			// them to a foul (or, for the CBA, a foul by description), so the
			// crosswalked stream no longer says which foul was offensive.
			const offensiveFouls = events.filter((event) => String(event.event_type).toUpperCase() === 'OF'
				|| (String(event.event_type) === 'FOUL' && String(event.description || '').includes('进攻犯规'))).length;
			offensiveFoulTotal += offensiveFouls;
			for (const [index, team] of teams.entries()) {
				rows.push({
					season: String(game.season_id),
					candidate: index === 0 ? counts.home : counts.away,
					tightened: Number(tightened[team.teamId].toFixed(3)),
					playerOreb: components[index].oreb - stored.filter((event) => String(event.team_id) === team.teamId
						&& Number(event.event_type) === 4 && String(event.sub_type) === '1' && !event.player_id).length,
					eventFormula: formulaPossessions(components[index]),
					boxFormula: formulaPossessions(boxComponents[index]),
					derived,
					countReference: countReference[index],
					countDerived,
					components: components[index],
					boxComponents: boxComponents[index],
				});
			}
		}
	} finally {
		database.close();
	}
	const mean = (values) => (values.length === 0 ? 0 : Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(3)));
	const meanAbsolute = (values) => mean(values.map((value) => Math.abs(value)));
	const withinOne = (values) => (values.length === 0 ? 0 : Number((values.filter((value) => Math.abs(value) <= 1).length / values.length).toFixed(4)));
	const pairs = rows.map((row) => ({ left: row.candidate, right: row.derived }));
	const measured = summarise(pairs);
	const countBasis = summarise(rows.map((row) => ({ left: row.candidate, right: row.countDerived })));
	const tightenedMeasured = summarise(rows.map((row) => ({ left: row.tightened, right: row.derived })));
	const componentTerms = [
		{ key: 'fga', label: 'fieldGoalAttempts' },
		{ key: 'fta', label: 'freeThrowAttempts' },
		{ key: 'oreb', label: 'offensiveRebounds' },
		{ key: 'tov', label: 'turnovers' },
	];
	const teamIdShare = totalEvents === 0 ? 0 : Number((joinedEvents / totalEvents).toFixed(4));
	const componentAgreement = teamIdShare < 0.9
		? null
		: Object.fromEntries(componentTerms.map(({ key, label }) => {
			const differences = rows.map((row) => row.components[key] - row.boxComponents[key]);
			return [label, { meanDifference: mean(differences), meanAbsoluteDifference: meanAbsolute(differences), withinOne: withinOne(differences) }];
		}));
	const seasons = [...new Set(rows.map((row) => row.season))].sort().map((season) => {
		const subset = rows.filter((row) => row.season === season);
		const seasonMeasured = summarise(subset.map((row) => ({ left: row.candidate, right: row.derived })));
		return {
			season,
			...seasonMeasured,
			components: teamIdShare < 0.9 ? null : Object.fromEntries(componentTerms.map(({ key, label }) => {
				const differences = subset.map((row) => row.components[key] - row.boxComponents[key]);
				return [label, mean(differences)];
			})),
		};
	});
	return {
		league: league.label,
		catalog: league.catalog,
		eventFormulaVersusBox: teamIdShare < 0.9 ? null : {
			mae: meanAbsolute(rows.map((row) => row.eventFormula - row.boxFormula)),
			bias: mean(rows.map((row) => row.eventFormula - row.boxFormula)),
			withinOne: withinOne(rows.map((row) => row.eventFormula - row.boxFormula)),
		},
		teamIdJoin: { share: teamIdShare, joinedEvents, totalEvents },
		candidate: {
			...measured,
			acceptance: evaluateFixtureBoxAcceptance(measured),
		},
		tightened: {
			...tightenedMeasured,
			acceptance: evaluateFixtureBoxAcceptance(tightenedMeasured),
		},
		countBasis: {
			...countBasis,
			reference: 'each side own box: FGA + made final free-throw trips - OREB + TOV',
			acceptance: evaluateFixtureBoxAcceptance(countBasis),
		},
		endings: {
			offensiveFoulsPerTeamGame: rows.length === 0 ? 0 : Number((offensiveFoulTotal / rows.length).toFixed(3)),
			madeFreeThrowTripsPerTeamGame: madeTripSides === 0 ? 0 : Number((madeTripTotal / (madeTripSides * 2)).toFixed(3)),
		},
		componentAgreement,
		seasons,
		ignoredEvents: Object.values(ignoredByType).reduce((total, value) => total + value, 0),
		skippedGames: skippedNoRows,
	};
}

/**
 * @description Scores every captured league against its own box.
 * @param {{databaseRoot?: string}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function auditBoxReference({ databaseRoot = DEFAULT_DATABASE_ROOT } = {}) {
	/** @type {Array<Record<string, unknown>>} */
	const leagues = [];
	for (const league of POSSESSION_LEAGUES) {
		const report = await auditLeague({ databaseRoot, league });
		leagues.push(report);
		console.log(JSON.stringify({
			league: report.league,
			teamIdShare: report.teamIdJoin.share,
			offensiveFouls: report.endings.offensiveFoulsPerTeamGame,
			candidateMae: report.candidate.mae,
			candidateBias: report.candidate.bias,
			tightenedMae: report.tightened.mae,
			tightenedBias: report.tightened.bias,
			tightenedWithinOne: report.tightened.withinOneShare,
			accepted: report.tightened.acceptance.accepted,
			countMae: report.countBasis.mae,
			countBias: report.countBasis.bias,
			countWithinOne: report.countBasis.withinOneShare,
			countAccepted: report.countBasis.acceptance.accepted,
			madeFreeThrowTrips: report.endings.madeFreeThrowTripsPerTeamGame,
		}));
	}
	return {
		generatedAt: new Date().toISOString(),
		reference: 'each game own box: the average of both sides` formulas (FGA + 0.44 FTA - OREB + TOV); the same endings are also scored on a count basis (FGA + made final free-throw trips - OREB + TOV)',
		acceptanceBar: BOX_REFERENCE_ACCEPTANCE,
		leagues,
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const args = process.argv.slice(2);
	const report = await auditBoxReference({ databaseRoot: arg(args, 'database-root') || DEFAULT_DATABASE_ROOT });
	const out = arg(args, 'out');
	if (out) {
		await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'w' });
		console.log(`Report written to ${out}`);
	}
}
