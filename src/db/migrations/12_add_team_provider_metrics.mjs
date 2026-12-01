/** Add a nullable JSON text slot for provider-native team metrics on existing databases. */

/**
 * @param {import('node:sqlite').DatabaseSync} db SQLite database connection.
 * @returns {void}
 */
export function up(db) {
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
	if (!tables.has('team_game_stats')) return;
	const columns = new Set(db.prepare('PRAGMA table_info(team_game_stats)').all().map(row => row.name));
	if (!columns.has('provider_metrics')) db.exec('ALTER TABLE team_game_stats ADD COLUMN provider_metrics TEXT');
}

/** SQLite column removal is intentionally omitted to keep this migration additive. */
export function down() {}
