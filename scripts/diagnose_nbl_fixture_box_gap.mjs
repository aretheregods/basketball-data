/**
 * @file diagnose_nbl_fixture_box_gap.mjs
 * @description Explains why NBL's event-stream candidate counts about two more
 * possessions per team than the provider's own fixture box.
 *
 * The gap is split into two parts that add up exactly:
 *
 *   1. the rule's own excess - candidate possessions minus the box formula
 *      applied to the *same* crosswalked events. This is possession counts the
 *      formula cannot see (a possession that ends in a foul, a technical free
 *      throw or a period end rather than a shot or a turnover).
 *   2. the feed's count difference - that formula minus the fixture box's own
 *      formula. This is the provider's own counter difference (a rebound or a
 *      turnover it counts differently), not a counting rule.
 *
 * Read-only. Usage:
 *   node scripts/diagnose_nbl_fixture_box_gap.mjs \
 *     [--database-root=data/SQL] [--raw-root=data/raw/nbl/pbp] \
 *     [--out=../docs/analysis-audits/nbl-fixture-box-gap.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import { crosswalkProviderEvents } from '../src/utils/provider_event_codes.mjs';
import { sumFixtureBox } from './audit_nbl_fixture_box_candidate.mjs';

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
 * @description Counts the box-formula components in a crosswalked stream.
 * @param {Array<Record<string, unknown>>} events - Crosswalked numeric events.
 * @param {string} teamId - The side to count.
 * @returns {{fga: number, fta: number, oreb: number, tov: number}}
 */
export function countComponents(events, teamId) {
	const totals = { fga: 0, fta: 0, oreb: 0, tov: 0 };
	for (const event of events) {
		if (event.team_id == null || String(event.team_id) !== teamId) continue;
		const code = Number(event.event_type);
		const subType = String(event.sub_type || '').toLowerCase();
		if (code === 1 || code === 2) totals.fga += 1;
		else if (code === 3) totals.fta += 1;
		else if (code === 4 && ['1', 'offensive', 'offensive rebound'].includes(subType)) totals.oreb += 1;
		else if (code === 5) totals.tov += 1;
	}
	return totals;
}

/**
 * @description Applies the box formula to component counts.
 * @param {{fga: number, fta: number, oreb: number, tov: number}} totals
 * @returns {number}
 */
export function formulaPossessions(totals) {
	return Number((totals.fga + (0.44 * totals.fta) - totals.oreb + totals.tov).toFixed(2));
}

/**
 * @description Splits the candidate's gap against the fixture box.
 * @param {{databaseRoot?: string, rawRoot?: string}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function diagnoseGap({ databaseRoot = 'data/SQL', rawRoot = 'data/raw/nbl/pbp' } = {}) {
	const database = new DatabaseSync(path.join(databaseRoot, 'NBL.sqlite'), { readOnly: true });
	const rows = [];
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
			const crosswalked = crosswalkProviderEvents(events, 'nbl');
			const teams = [
				{ teamId: String(game.home_team_id), name: String(game.home_name || '') },
				{ teamId: String(game.away_team_id), name: String(game.away_name || '') },
			];
			const sideCounts = countNbaPossessions(crosswalked.events, {
				homeTeamId: teams[0].teamId, awayTeamId: teams[1].teamId,
			});
			for (const team of teams) {
				const row = fixtureRows.find((entry) => String(entry.team?.name || '').trim().toLowerCase() === team.name.trim().toLowerCase());
				if (!row) continue;
				const fixtureTotal = totals.get(String(row.team?.team_code || '').trim());
				if (!fixtureTotal) continue;
				const components = countComponents(crosswalked.events, team.teamId);
				const candidate = team.teamId === teams[0].teamId ? sideCounts.home : sideCounts.away;
				const eventFormula = formulaPossessions(components);
				const fixtureFormula = fixtureTotal.possessions;
				rows.push({
					season: String(game.season_id),
					candidate,
					eventFormula,
					fixtureFormula,
					ruleExcess: Number((candidate - eventFormula).toFixed(2)),
					feedDifference: Number((eventFormula - fixtureFormula).toFixed(2)),
					gap: Number((candidate - fixtureFormula).toFixed(2)),
					components,
					fixtureComponents: {
						fga: fixtureTotal.fga, fta: fixtureTotal.fta, oreb: fixtureTotal.oreb, tov: fixtureTotal.tov,
					},
				});
			}
		}
	} finally {
		database.close();
	}
	const mean = (values) => (values.length === 0 ? 0 : Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(3)));
	const seasons = [...new Set(rows.map((row) => row.season))].sort();
	const bySeason = seasons.map((season) => {
		const subset = rows.filter((row) => row.season === season);
		return {
			season,
			teamGames: subset.length,
			gap: mean(subset.map((row) => row.gap)),
			ruleExcess: mean(subset.map((row) => row.ruleExcess)),
			feedDifference: mean(subset.map((row) => row.feedDifference)),
			candidateMinusEventFga: mean(subset.map((row) => row.candidate - row.components.fga)),
			eventOrbMinusFixtureOrb: mean(subset.map((row) => row.components.oreb - row.fixtureComponents.oreb)),
			eventTovMinusFixtureTov: mean(subset.map((row) => row.components.tov - row.fixtureComponents.tov)),
			possessionWithoutShotShare: Number((subset.filter((row) => row.candidate > row.components.fga + row.components.tov).length / subset.length).toFixed(4)),
		};
	});
	return {
		generatedAt: new Date().toISOString(),
		identity: 'gap = ruleExcess + feedDifference',
		teamGames: rows.length,
		gap: mean(rows.map((row) => row.gap)),
		ruleExcess: mean(rows.map((row) => row.ruleExcess)),
		feedDifference: mean(rows.map((row) => row.feedDifference)),
		seasons: bySeason,
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const args = process.argv.slice(2);
	const report = await diagnoseGap({
		databaseRoot: arg(args, 'database-root') || 'data/SQL',
		rawRoot: arg(args, 'raw-root') || 'data/raw/nbl/pbp',
	});
	console.log(JSON.stringify(report, null, 1));
	const out = arg(args, 'out');
	if (out) {
		await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'w' });
		console.log(`Report written to ${out}`);
	}
}
