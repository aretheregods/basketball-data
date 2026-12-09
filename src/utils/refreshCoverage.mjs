import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/**
 * @typedef {Record<string, number | null>} CoverageSnapshot
 */

/**
 * @description Counts the product-visible rows a refresh must not silently reduce.
 * A missing table or column yields null so a league whose catalog predates a feature
 * is skipped for that metric instead of being treated as a drop to zero.
 * @param {string} databasePath - League staging SQLite file.
 * @returns {CoverageSnapshot | null} Null when the catalog does not exist yet.
 */
export function readCoverage(databasePath) {
	if (!existsSync(databasePath)) return null;
	const database = new DatabaseSync(databasePath, { readOnly: true });
	/**
	 * @param {string} sql
	 * @returns {number | null}
	 */
	const count = (sql) => {
		try {
			const row = database.prepare(sql).get();
			return row && typeof row.count === 'number' ? row.count : null;
		} catch {
			return null;
		}
	};
	try {
		return {
			games: count('SELECT COUNT(*) AS count FROM games'),
			finalGames: count("SELECT COUNT(*) AS count FROM games WHERE game_state = 'final'"),
			teamGameStats: count('SELECT COUNT(*) AS count FROM team_game_stats'),
			playerGameStats: count('SELECT COUNT(*) AS count FROM player_game_stats'),
			providerTeamRows: count(
				"SELECT COUNT(*) AS count FROM team_game_stats WHERE provider_metrics IS NOT NULL AND json_valid(provider_metrics)",
			),
			pbpGames: count('SELECT COUNT(DISTINCT game_id) AS count FROM game_play_by_play'),
			pbpEvents: count('SELECT COUNT(*) AS count FROM game_play_by_play'),
			pbpStints: count('SELECT COUNT(*) AS count FROM game_stints'),
		};
	} finally {
		database.close();
	}
}

/**
 * @description Names every metric whose count fell. New zeros and newly created
 * catalogs are not drops; a metric that was null (unsupported) is ignored.
 * @param {CoverageSnapshot | null} before - Snapshot taken before the refresh.
 * @param {CoverageSnapshot | null} after - Snapshot taken after the refresh.
 * @returns {string[]} Human-readable drops, empty when coverage held.
 */
export function findCoverageDrops(before, after) {
	if (!before || !after) return [];
	/** @type {string[]} */
	const drops = [];
	for (const [metric, previous] of Object.entries(before)) {
		const current = after[metric];
		if (typeof previous !== 'number' || typeof current !== 'number') continue;
		if (current < previous) drops.push(`${metric} ${previous} -> ${current}`);
	}
	return drops;
}
