/**
 * @file audit_bleague_fixture_box_candidate.mjs
 * @description Fixture-level box test for B.League: the crosswalked event-stream
 * possession count against the declaration the provider itself publishes.
 *
 * B.League's captures carry no `data.team_match_statistics` block. They do carry
 * one shared whole-game possession figure per team under
 * `team_game_stats.provider_metrics.poss` (`possScope: "shared_game_estimate"`,
 * the same value for both sides). It is an estimate, not a declared count: it
 * matches `FGA + 0.44 FTA - OREB + TOV` exactly in only 3 of 1,204 rows (max
 * difference 4.44), so the same caveat as the WNBA reference applies.
 *
 * Read-only. Usage:
 *   node scripts/audit_bleague_fixture_box_candidate.mjs \
 *     [--database-root=data/SQL] [--season=2025] \
 *     [--out=../docs/analysis-audits/bleague-fixture-box-2026-12-05.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import { crosswalkProviderEvents } from '../src/utils/provider_event_codes.mjs';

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
 * @description Runs the fixture-level box test for one league.
 * @param {{databaseRoot?: string, league?: string, provider?: string, seasons?: string[]}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function auditFixtureBox({ databaseRoot = 'data/SQL', league = 'BLEAGUE', provider = 'bleague', seasons = [] } = {}) {
	const database = new DatabaseSync(path.join(databaseRoot, `${league}.sqlite`), { readOnly: true });
	const rows = [];
	try {
		const seasonFilter = seasons.length > 0 ? `WHERE g.season_id IN (${seasons.map(() => '?').join(',')})` : '';
		const games = database.prepare(`
			SELECT g.id, g.season_id, g.home_team_id, g.away_team_id
			FROM games g
			${seasonFilter}
			ORDER BY g.id
		`).all(...seasons);
		const events = database.prepare(`
			SELECT game_id, event_type, sub_type, team_id, player_id, description, period, clock,
				seconds_remaining, home_score, away_score
			FROM game_play_by_play ORDER BY game_id, period, source_action_id, event_id
		`).all();
		const declared = new Map();
		for (const row of database.prepare(`
			SELECT game_id, team_id, provider_metrics FROM team_game_stats
		`).all()) {
			let metrics;
			try {
				metrics = row.provider_metrics == null ? null : JSON.parse(String(row.provider_metrics));
			} catch {
				metrics = null;
			}
			if (!metrics || typeof metrics.poss !== 'number') continue;
			declared.set(`${row.game_id}|${row.team_id}`, { poss: metrics.poss, scope: metrics.possScope ?? null });
		}
		const eventsByGame = new Map();
		for (const event of events) {
			const key = String(event.game_id);
			if (!eventsByGame.has(key)) eventsByGame.set(key, []);
			eventsByGame.get(key).push({ ...event, event_type: String(event.event_type) });
		}
		for (const game of games) {
			const gameId = String(game.id);
			const gameEvents = eventsByGame.get(gameId);
			if (!gameEvents || gameEvents.length === 0) continue;
			const crosswalked = crosswalkProviderEvents(gameEvents, provider);
			const homeId = String(game.home_team_id);
			const awayId = String(game.away_team_id);
			const counts = countNbaPossessions(crosswalked.events, { homeTeamId: homeId, awayTeamId: awayId });
			for (const [teamId, candidate] of [[homeId, counts.home], [awayId, counts.away]]) {
				const reference = declared.get(`${gameId}|${teamId}`) ?? declared.get(`${gameId}|${teamId.toUpperCase()}`) ?? null;
				if (!reference) continue;
				rows.push({
					season: String(game.season_id),
					gameId,
					candidate,
					reference: reference.poss,
					scope: reference.scope,
					difference: Number((candidate - reference.poss).toFixed(3)),
				});
			}
		}
	} finally {
		database.close();
	}
	const mean = (values) => (values.length === 0 ? 0 : Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(3)));
	const summary = (subset) => ({
		sides: subset.length,
		games: new Set(subset.map((row) => row.gameId)).size,
		mae: mean(subset.map((row) => Math.abs(row.difference))),
		bias: mean(subset.map((row) => row.difference)),
		withinOne: Number((subset.filter((row) => Math.abs(row.difference) <= 1).length / Math.max(1, subset.length)).toFixed(4)),
		withinTwo: Number((subset.filter((row) => Math.abs(row.difference) <= 2).length / Math.max(1, subset.length)).toFixed(4)),
	});
	return {
		generatedAt: new Date().toISOString(),
		league,
		reference: 'team_game_stats.provider_metrics.poss (provider-published shared_game_estimate, not a declared count)',
		pooled: summary(rows),
		seasons: [...new Set(rows.map((row) => row.season))].sort()
			.map((season) => ({ season, ...summary(rows.filter((row) => row.season === season)) })),
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const args = process.argv.slice(2);
	const season = arg(args, 'season');
	const report = await auditFixtureBox({
		databaseRoot: arg(args, 'database-root') || 'data/SQL',
		league: arg(args, 'league') || 'BLEAGUE',
		provider: arg(args, 'provider') || 'bleague',
		seasons: season ? [season] : [],
	});
	console.log(JSON.stringify(report.pooled, null, 1));
	for (const entry of report.seasons) console.log(JSON.stringify(entry));
	const out = arg(args, 'out');
	if (out) {
		await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'w' });
		console.log(`Report written to ${out}`);
	}
}
