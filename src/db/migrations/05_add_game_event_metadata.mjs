/**
 * @description Adds event classification fields to the shared games catalog on existing databases.
 * @param {import('node:sqlite').DatabaseSync} db - The node:sqlite database connection
 * @param {string} [leagueId=''] - League identifier (reserved for conditional migrations)
 * @returns {void}
 */
export function up(db, leagueId = '') {
	const hasGames = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='games'").get();
	if (!hasGames) return;
	const columns = db.prepare('PRAGMA table_info(games)').all();
	if (!columns.some(column => column.name === 'event_type')) db.exec("ALTER TABLE games ADD COLUMN event_type TEXT NOT NULL DEFAULT 'league_game'");
	if (!columns.some(column => column.name === 'event_name')) db.exec('ALTER TABLE games ADD COLUMN event_name TEXT');
	if (!columns.some(column => column.name === 'is_special_event')) db.exec('ALTER TABLE games ADD COLUMN is_special_event INTEGER NOT NULL DEFAULT 0');
}

/**
 * @description No-op because SQLite column removal is not required for this additive migration.
 * @param {import('node:sqlite').DatabaseSync} db - The node:sqlite database connection
 * @param {string} [leagueId=''] - League identifier
 * @returns {void}
 */
export function down(db, leagueId = '') {
	// Additive schema change; columns are retained on downgrade.
}
