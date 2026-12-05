/**
 * @file export_nba_candidate_possessions.mjs
 * @description Exports the accepted event-derived NBA possession count per
 * team-game, so the Python RAPM experiment can use it as a stint denominator
 * without re-implementing the rules.
 *
 * The candidate is `countNbaPossessions`, the estimator the NBA acceptance bar
 * already passed at 0.477 mean absolute difference and 94.35% within one. The
 * box formula is written beside it so a scaled stint can be reported against the
 * same denominator it replaces. Read-only.
 *
 * Usage:
 *   node scripts/export_nba_candidate_possessions.mjs \
 *     [--database-root=data/SQL] [--out=../docs/analysis-audits/nba-candidate-possessions.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';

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

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const databaseRoot = arg(args, 'database-root') || path.join(root, DEFAULT_DATABASE_ROOT);
const out = arg(args, 'out') || path.join(root, '..', 'docs', 'analysis-audits', 'nba-candidate-possessions.json');

const database = new DatabaseSync(path.join(databaseRoot, 'NBA.sqlite'), { readOnly: true });
/** @type {Record<string, {season: string, candidate: number, formula: number}>} */
const games = {};
try {
	const sides = database.prepare(`
		SELECT g.id, g.season_id, g.home_team_id, g.away_team_id
		FROM games g
		JOIN team_game_stats h ON h.game_id = g.id AND h.team_id = g.home_team_id
		JOIN team_game_stats a ON a.game_id = g.id AND a.team_id = g.away_team_id
	`).all();
	const boxRows = database.prepare('SELECT game_id, team_id, fga, fta, oreb, tov FROM team_game_stats').all();
	const box = new Map(boxRows.map((row) => [`${row.game_id}:${row.team_id}`, row]));
	const eventRows = database.prepare(`
		SELECT game_id, event_type, sub_type, team_id, player_id, description, period,
			seconds_remaining, home_score, away_score, possession_team_id, loc_x, loc_y,
			shot_distance, is_scoring_play
		FROM game_play_by_play ORDER BY game_id, period, source_action_id, event_id
	`).all();
	const eventsByGame = new Map();
	for (const row of eventRows) {
		const key = String(row.game_id);
		if (!eventsByGame.has(key)) eventsByGame.set(key, []);
		eventsByGame.get(key).push({ ...row, event_type: String(row.event_type) });
	}
	for (const game of sides) {
		const gameId = String(game.id);
		const events = eventsByGame.get(gameId);
		if (!events || events.length === 0) continue;
		const teams = { homeTeamId: String(game.home_team_id), awayTeamId: String(game.away_team_id) };
		const candidate = countNbaPossessions(events, teams);
		const boxValue = (teamId) => {
			const row = box.get(`${gameId}:${teamId}`);
			if (!row) return null;
			return Number(row.fga || 0) + (0.44 * Number(row.fta || 0)) - Number(row.oreb || 0) + Number(row.tov || 0);
		};
		const homeBox = boxValue(teams.homeTeamId);
		const awayBox = boxValue(teams.awayTeamId);
		if (homeBox === null || awayBox === null) continue;
		games[gameId] = {
			season: String(game.season_id),
			candidate: Number((candidate.home + candidate.away).toFixed(2)),
			formula: Number((homeBox + awayBox).toFixed(2)),
		};
	}
} finally {
	database.close();
}

await fs.writeFile(out, `${JSON.stringify({
	generatedAt: new Date().toISOString(),
	source: 'countNbaPossessions over the catalog play-by-play',
	formula: 'FGA + 0.44 * FTA - OREB + TOV',
	games,
}, null, 2)}\n`, { flag: 'w' });
console.log(`Wrote ${Object.keys(games).length} games to ${out}`);
