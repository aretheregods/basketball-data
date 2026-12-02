#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * @description Reconciles a league catalog's game state from the provider-derived box score each
 * game already carries. A past game with both team rows, a team row matching each catalog side and
 * finite points is a completed game: the provider only publishes a box score for a game that has been
 * played. The rule never invents a number (a missing points value blocks the game) and never
 * overwrites a conflicting stored score (a conflicting pair blocks the game and is reported), so a
 * catalog defect is repaired explicitly instead of a score discrepancy being smoothed away.
 */

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
/**
 * @description Reads a `--name=value` argument.
 * @param {string} name - Argument name without dashes.
 * @returns {string | undefined} Argument value when present.
 */
function arg(name) {
	const prefix = `--${name}=`;
	return args.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}
const writeEnabled = args.includes('--write');
const onlyLeagues = (arg('league') || '').split(',').map((value) => value.trim()).filter(Boolean);

/**
 * @description Returns the UTC calendar date used as the "past" boundary, so a test can pin it.
 * @returns {string} `YYYY-MM-DD`
 */
function todayUtc() {
	return arg('today') || new Date().toISOString().slice(0, 10);
}

/**
 * @description Plans the reconciliation for one league database.
 * @param {DatabaseSync} db - League database.
 * @param {string} today - Inclusive-upper-bound calendar date (`YYYY-MM-DD`); a game on this date is
 *   not treated as completed.
 * @returns {{scanned: number, ready: Array<{id: string, homeScore: number, awayScore: number,
 *   previousState: string, previousHomeScore: number|null, previousAwayScore: number|null}>,
 *   blocked: Array<{id: string, reason: string}>}} Plan.
 */
export function planCompletedGameReconciliation(db, today) {
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)));
	if (!tables.has('games') || !tables.has('team_game_stats')) {
		return { scanned: 0, ready: [], blocked: [] };
	}
	const gameColumns = new Set(db.prepare('PRAGMA table_info(games)').all().map((row) => String(row.name)));
	if (!gameColumns.has('game_state')) {
		return { scanned: 0, ready: [], blocked: [] };
	}
	const games = db.prepare(`SELECT id, game_date, game_state, home_team_id, away_team_id, home_score, away_score
		FROM games WHERE game_state IS NOT 'final' AND game_date IS NOT NULL AND game_date < ?
		ORDER BY game_date, id`).all(today);
	const teamRows = db.prepare('SELECT CAST(team_id AS TEXT) AS team_id, pts FROM team_game_stats WHERE game_id = ? ORDER BY team_id');
	const ready = [];
	const blocked = [];
	for (const game of games) {
		const rows = teamRows.all(game.id);
		if (rows.length !== 2) {
			blocked.push({ id: String(game.id), reason: `team-rows=${rows.length}` });
			continue;
		}
		if (rows.some((row) => row.pts === null || !Number.isFinite(Number(row.pts)))) {
			blocked.push({ id: String(game.id), reason: 'missing-team-points' });
			continue;
		}
		const byTeam = new Map(rows.map((row) => [String(row.team_id), Number(row.pts)]));
		const homeTeam = String(game.home_team_id);
		const awayTeam = String(game.away_team_id);
		if (!byTeam.has(homeTeam) || !byTeam.has(awayTeam)) {
			blocked.push({ id: String(game.id), reason: 'team-identity-mismatch' });
			continue;
		}
		const homeScore = byTeam.get(homeTeam);
		const awayScore = byTeam.get(awayTeam);
		if ((game.home_score !== null && Number(game.home_score) !== homeScore)
			|| (game.away_score !== null && Number(game.away_score) !== awayScore)) {
			blocked.push({ id: String(game.id), reason: 'score-conflict' });
			continue;
		}
		ready.push({
			id: String(game.id),
			homeScore,
			awayScore,
			previousState: String(game.game_state),
			previousHomeScore: game.home_score === null ? null : Number(game.home_score),
			previousAwayScore: game.away_score === null ? null : Number(game.away_score),
		});
	}
	return { scanned: games.length, ready, blocked };
}

/**
 * @description Applies a reconciliation plan, leaving an already-final game untouched.
 * @param {DatabaseSync} db - League database.
 * @param {ReturnType<typeof planCompletedGameReconciliation>['ready']} ready - Planned repairs.
 * @returns {number} Number of rows updated.
 */
export function applyCompletedGameReconciliation(db, ready) {
	// Catalogs whose games table predates the shared state column have no plan to apply.
	const gameColumns = new Set(db.prepare('PRAGMA table_info(games)').all().map((row) => String(row.name)));
	if (!gameColumns.has('game_state') || ready.length === 0) return 0;
	const statement = db.prepare("UPDATE games SET game_state = 'final', home_score = ?, away_score = ? WHERE id = ? AND game_state IS NOT 'final'");
	let updated = 0;
	for (const game of ready) {
		updated += Number(statement.run(game.homeScore, game.awayScore, game.id).changes);
	}
	return updated;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const today = todayUtc();
	const reports = [];
	for (const file of (await fs.readdir(path.join(root, 'data/SQL'))).sort()) {
		if (!file.endsWith('.sqlite') || file.includes('_TEST')) continue;
		if (onlyLeagues.length > 0 && !onlyLeagues.includes(file.replace(/\.sqlite$/, ''))) continue;
		const db = new DatabaseSync(path.join(root, 'data/SQL', file));
		try {
			const plan = planCompletedGameReconciliation(db, today);
			const updated = writeEnabled ? applyCompletedGameReconciliation(db, plan.ready) : 0;
			reports.push({
				league: file.replace(/\.sqlite$/, ''),
				scannedPastNonFinalGames: plan.scanned,
				ready: plan.ready.length,
				updated,
				blocked: plan.blocked.length,
				blockedReasons: plan.blocked.reduce((counts, entry) => {
					counts[entry.reason] = (counts[entry.reason] || 0) + 1;
					return counts;
				}, {}),
				games: plan.ready.map((game) => ({
					gameId: game.id,
					previousState: game.previousState,
					homeScore: game.homeScore,
					awayScore: game.awayScore,
					previousHomeScore: game.previousHomeScore,
					previousAwayScore: game.previousAwayScore,
				})),
			});
		} finally {
			db.close();
		}
	}
	const output = {
		auditVersion: 'completed-game-catalog-reconciliation-v1',
		generatedAt: new Date().toISOString(),
		writeEnabled,
		today,
		rule: 'A game dated before today with exactly two team rows, one matching each catalog side and finite points on both, completed. A missing points value or a conflicting stored score blocks the game instead of being repaired.',
		reports,
	};
	const serialized = JSON.stringify(output, null, 2);
	console.log(serialized);
	const reportArg = arg('report');
	if (reportArg) {
		const reportPath = path.resolve(root, reportArg);
		await fs.mkdir(path.dirname(reportPath), { recursive: true });
		await fs.writeFile(reportPath, serialized, { flag: 'wx' });
	}
}
