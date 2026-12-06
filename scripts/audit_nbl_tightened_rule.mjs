/**
 * @file audit_nbl_tightened_rule.mjs
 * @description Scores NBL's candidate against a tightened free-throw and
 * period-end rule instead of the shipped one.
 *
 * The shipped rule charges a whole possession for a made final free throw and a
 * whole possession for a period end. The provider's box formula credits 0.44 per
 * free-throw attempt and has no period-end term. This run keeps every other
 * ending at one possession and replaces only those two weights, then scores the
 * result against the provider's own fixture box with the same ±2.0 / 90% bar.
 *
 * The change is a counterfactual measurement, not a rule: the charge hook is
 * read-only, so the shipped count is untouched. Because the tightened weights
 * reproduce the box formula's own terms, a failure here cannot be blamed on the
 * free-throw or period-end weighting any more, and the remaining difference is
 * the crosswalked stream's own components.
 *
 * The box's `offensive_rebounds` also counts team rebounds the play-by-play does
 * not state consistently: the player rows match the provider's own player totals
 * to within 0.1 every season, while the team rows are unattributed in 2021,
 * absent from the box in 2022, duplicated in 2024 and 1.5-3.0 short or over in
 * 2025-2026. A second score (`resolved`) therefore compares player rebounds on
 * both sides, so the OREB term is the concept both products share.
 *
 * Read-only. Usage:
 *   node scripts/audit_nbl_tightened_rule.mjs \
 *     [--database-root=data/SQL] [--raw-root=data/raw/nbl/pbp] \
 *     [--out=../docs/analysis-audits/nbl-tightened-rule-2026-12-05.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import { crosswalkProviderEvents } from '../src/utils/provider_event_codes.mjs';
import {
	NBL_FIXTURE_BOX_ACCEPTANCE,
	evaluateFixtureBoxAcceptance,
	sumFixtureBox,
	sumPlayerFixtureBox,
	summarise,
} from './audit_nbl_fixture_box_candidate.mjs';
import { countComponents, formulaPossessions } from './diagnose_nbl_fixture_box_gap.mjs';

const DEFAULT_DATABASE_ROOT = 'data/SQL';
const DEFAULT_RAW_ROOT = 'data/raw/nbl/pbp';

/**
 * @description The tightened weights this run tests. They are the box formula's
 * own terms, not a bar: the acceptance bar stays the rejected rebuild's ±2.0 and
 * 90% within one possession.
 * @type {Readonly<{freeThrowWeightPerAttempt: number, periodEndWeight: number}>}
 */
export const NBL_TIGHTENED_RULE = Object.freeze({
	freeThrowWeightPerAttempt: 0.44,
	periodEndWeight: 0,
});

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
 * @description Weight a charged possession receives under the tightened rule.
 * @param {string} kind - The ending action reported by the counter.
 * @param {Record<string, unknown> | undefined} detail - Charge detail.
 * @returns {number}
 */
export function tightenedChargeWeight(kind, detail) {
	if (kind === 'period-end') return NBL_TIGHTENED_RULE.periodEndWeight;
	if (kind === 'made-free-throw') {
		return NBL_TIGHTENED_RULE.freeThrowWeightPerAttempt * Number(detail?.attempts ?? 1);
	}
	return 1;
}

/**
 * @description Audits every captured NBL fixture under the tightened rule.
 * @param {{databaseRoot?: string, rawRoot?: string}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function auditTightenedRule({ databaseRoot = DEFAULT_DATABASE_ROOT, rawRoot = DEFAULT_RAW_ROOT } = {}) {
			const database = new DatabaseSync(path.join(databaseRoot, 'NBL.sqlite'), { readOnly: true });
		const rows = [];
		let playerMissing = 0;
		try {
		const games = database.prepare(`
			SELECT g.id, g.season_id, g.home_team_id, g.away_team_id,
				h.team_name AS home_name, a.team_name AS away_name
			FROM games g
			JOIN team_game_stats h ON h.game_id = g.id AND h.team_id = g.home_team_id
			JOIN team_game_stats a ON a.game_id = g.id AND a.team_id = g.away_team_id
		`).all();
		const eventRows = database.prepare(`
			SELECT game_id, event_type, sub_type, team_id, player_id, description, period, clock,
				seconds_remaining, home_score, away_score, possession_team_id
			FROM game_play_by_play ORDER BY game_id, period, source_action_id, event_id
		`).all();
		const eventsByGame = new Map();
		for (const row of eventRows) {
			const key = String(row.game_id);
			if (!eventsByGame.has(key)) eventsByGame.set(key, []);
			eventsByGame.get(key).push({ ...row, event_type: String(row.event_type) });
		}
		for (const game of games) {
			const gameId = String(game.id);
			const events = eventsByGame.get(gameId);
			if (!events || events.length === 0) continue;
			const year = gameId.match(/^O(\d{4})_/)?.[1];
			if (!year) continue;
			let fixture;
			try {
				fixture = JSON.parse(await fs.readFile(path.join(rawRoot, year, `${gameId}.json`), 'utf8'));
			} catch {
				continue;
			}
			const fixtureRows = fixture?.data?.team_match_statistics;
			if (!Array.isArray(fixtureRows) || fixtureRows.length === 0) continue;
			const totals = sumFixtureBox(fixtureRows);
			if (totals.size !== 2) continue;
			const playerTotals = sumPlayerFixtureBox(fixture?.data?.player_match_statistics || []);
			const crosswalked = crosswalkProviderEvents(events, 'nbl');
			const teams = [
				{ teamId: String(game.home_team_id), name: String(game.home_name || '') },
				{ teamId: String(game.away_team_id), name: String(game.away_name || '') },
			];
			/** @type {Record<string, number>} */
			const tightened = { [teams[0].teamId]: 0, [teams[1].teamId]: 0 };
			const shipped = countNbaPossessions(crosswalked.events, {
				homeTeamId: teams[0].teamId,
				awayTeamId: teams[1].teamId,
			}, {
				onCharge: (teamId, kind, detail) => {
					if (!(teamId in tightened)) return;
					tightened[teamId] += tightenedChargeWeight(kind, detail);
				},
			});
			for (const [index, team] of teams.entries()) {
				const row = fixtureRows.find((entry) => String(entry.team?.name || '').trim().toLowerCase() === team.name.trim().toLowerCase());
				if (!row) continue;
				const total = totals.get(String(row.team?.team_code || '').trim());
				if (!total) continue;
				const player = playerTotals.get(team.name.trim().toLowerCase());
				if (!player) {
					playerMissing += 1;
					continue;
				}
				const components = countComponents(crosswalked.events, team.teamId);
				// Player rebounds are the only OREB the provider's box and its
				// play-by-play both state. Team rows are kept out of this score so
				// the term measures the same concept on both sides.
				const playerOreb = crosswalked.events.filter((event) => String(event.team_id) === team.teamId
					&& Number(event.event_type) === 4
					&& ['1', 'offensive', 'offensive rebound'].includes(String(event.sub_type || '').toLowerCase())
					&& event.player_id != null).length;
				const resolvedComponents = { ...components, oreb: playerOreb };
				rows.push({
					season: String(game.season_id),
					tightened: Number(tightened[team.teamId].toFixed(3)),
					shipped: index === 0 ? shipped.home : shipped.away,
					eventFormula: formulaPossessions(components),
					fixtureFormula: total.possessions,
					components,
					fixtureComponents: { fga: total.fga, fta: total.fta, oreb: total.oreb, tov: total.tov },
					playerComponents: player,
					resolvedComponents,
					resolvedEventFormula: formulaPossessions(resolvedComponents),
					resolvedFixtureFormula: player.possessions,
					teamRebounds: {
						fixture: Number((total.oreb - player.oreb).toFixed(2)),
						stream: Number((components.oreb - playerOreb).toFixed(2)),
					},
					// The tightened rule charges a made trip 0.44 per attempt and a
					// missed attempt nothing, while the box formula charges 0.44 per
					// attempt whether it is made or missed.
					missedFreeThrowAttempts: crosswalked.events.filter((event) => String(event.team_id) === team.teamId
						&& Number(event.event_type) === 3
						&& String(event.shot_result || '') === 'missed').length,
				});
			}
		}
	} finally {
		database.close();
	}
	const mean = (values) => (values.length === 0 ? 0 : Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(3)));
	const meanAbsolute = (values) => mean(values.map((value) => Math.abs(value)));
	const withinOne = (values) => Number((values.filter((value) => Math.abs(value) <= 1).length / Math.max(1, values.length)).toFixed(4));
	/** @type {Array<{key: 'fga'|'fta'|'oreb'|'tov', weight: number, label: string}>} */
	const componentTerms = [
		{ key: 'fga', weight: 1, label: 'fieldGoalAttempts' },
		{ key: 'fta', weight: 0.44, label: 'freeThrowAttempts' },
		{ key: 'oreb', weight: -1, label: 'offensiveRebounds' },
		{ key: 'tov', weight: 1, label: 'turnovers' },
	];
	/**
	 * @description Attributes the tightened residual to the stream's own components.
	 * The tightened count lands within ~0.2 possessions of the box formula on the
	 * same stream, so `withinOneWithoutIt` shows how many team-games would be
	 * inside one possession if that component agreed with the fixture box.
	 * @param {Array<{tightened: number, fixtureFormula: number, components: Record<string, number>, fixtureComponents: Record<string, number>}>} subset
	 * @returns {Record<string, unknown>}
	 */
	const residualProfile = (subset, {
		formula = 'fixtureFormula',
		fixtureComponents = 'fixtureComponents',
		eventFormula = 'eventFormula',
		streamComponents = 'components',
	} = {}) => {
		const residual = subset.map((row) => row.tightened - row[formula]);
		// `tightened - eventFormula` is what the tightened weights still charge
		// beyond the box formula on the same stream; `eventFormula - fixture` is
		// what the stream's own components differ from the fixture box.
		const ruleOffset = subset.map((row) => row.tightened - row[eventFormula]);
		const componentOffset = subset.map((row) => row[eventFormula] - row[formula]);
		/** @type {Record<string, unknown>} */
		const components = {};
		for (const { key, weight, label } of componentTerms) {
			const differences = subset.map((row) => row[streamComponents][key] - row[fixtureComponents][key]);
			components[label] = {
				meanDifference: mean(differences),
				meanAbsoluteDifference: meanAbsolute(differences),
				withinOneWithoutIt: withinOne(residual.map((value, index) => value - weight * differences[index])),
			};
		}
		return {
			teamGames: subset.length,
			withinOne: withinOne(residual),
			mae: meanAbsolute(residual),
			bias: mean(residual),
			ruleOffset: {
				bias: mean(ruleOffset),
				mae: meanAbsolute(ruleOffset),
				withinOne: withinOne(ruleOffset),
			},
			componentOffset: {
				bias: mean(componentOffset),
				mae: meanAbsolute(componentOffset),
				withinOne: withinOne(componentOffset),
			},
			components,
		};
	};
	const pairs = rows.map((row) => ({ left: row.tightened, right: row.fixtureFormula }));
	const measured = summarise(pairs);
	const seasonReports = [...new Set(rows.map((row) => row.season))].sort().map((season) => {
		const subset = rows.filter((row) => row.season === season);
		return { season, ...summarise(subset.map((row) => ({ left: row.tightened, right: row.fixtureFormula }))) };
	});
	const resolvedMeasured = summarise(rows.map((row) => ({ left: row.tightened, right: row.resolvedFixtureFormula })));
	const resolvedSeasonReports = [...new Set(rows.map((row) => row.season))].sort().map((season) => {
		const subset = rows.filter((row) => row.season === season);
		return {
			season,
			...summarise(subset.map((row) => ({ left: row.tightened, right: row.resolvedFixtureFormula }))),
			residual: residualProfile(subset, {
				formula: 'resolvedFixtureFormula',
				fixtureComponents: 'playerComponents',
				eventFormula: 'resolvedEventFormula',
				streamComponents: 'resolvedComponents',
			}),
			missedFreeThrow: {
				attemptsPerTeamGame: mean(subset.map((row) => row.missedFreeThrowAttempts)),
				unweightedFormulaCharge: Number((0.44 * mean(subset.map((row) => row.missedFreeThrowAttempts))).toFixed(3)),
				tightenedMinusPlayerFormula: mean(subset.map((row) => row.tightened - row.resolvedFixtureFormula)),
			},
		};
	});
	const teamReboundDifference = rows.map((row) => row.teamRebounds.fixture - row.teamRebounds.stream);
	return {
		generatedAt: new Date().toISOString(),
		rule: NBL_TIGHTENED_RULE,
		reference: 'fixture payload data.team_match_statistics (provider box), latest cumulative row per team',
		acceptanceBar: NBL_FIXTURE_BOX_ACCEPTANCE,
		tightenedBox: measured,
		acceptance: evaluateFixtureBoxAcceptance(measured),
		shippedBias: mean(rows.map((row) => row.shipped - row.fixtureFormula)),
		tightenedMinusShipped: mean(rows.map((row) => row.tightened - row.shipped)),
		tightenedMinusEventFormula: mean(rows.map((row) => row.tightened - row.eventFormula)),
		residualProfile: residualProfile(rows),
		resolved: {
			reference: 'fixture payload data.player_match_statistics (provider player rows), whole-game sums',
			tightenedBox: resolvedMeasured,
			acceptance: evaluateFixtureBoxAcceptance(resolvedMeasured),
			residualProfile: residualProfile(rows, {
				formula: 'resolvedFixtureFormula',
				fixtureComponents: 'playerComponents',
				eventFormula: 'resolvedEventFormula',
				streamComponents: 'resolvedComponents',
			}),
			seasons: resolvedSeasonReports,
			teamReboundDisagreement: {
				teamGames: rows.length,
				fixtureMean: mean(rows.map((row) => row.teamRebounds.fixture)),
				streamMean: mean(rows.map((row) => row.teamRebounds.stream)),
				meanAbsolute: meanAbsolute(teamReboundDifference),
				withinOne: withinOne(teamReboundDifference),
			},
		},
		playerRowsMissing: playerMissing,
		seasons: seasonReports.map((season) => ({
			...season,
			residual: residualProfile(rows.filter((row) => row.season === season.season)),
		})),
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const args = process.argv.slice(2);
	const report = await auditTightenedRule({
		databaseRoot: arg(args, 'database-root') || DEFAULT_DATABASE_ROOT,
		rawRoot: arg(args, 'raw-root') || DEFAULT_RAW_ROOT,
	});
	console.log(JSON.stringify({ ...report, seasons: undefined }, null, 1));
	for (const season of report.seasons) console.log(JSON.stringify(season));
	const out = arg(args, 'out');
	if (out) {
		await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'w' });
		console.log(`Report written to ${out}`);
	}
}
