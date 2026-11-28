/** Ensure legacy catalog tables have the optional abbreviation column. */

/**
 * Adds the catalog abbreviation column when an existing teams table predates
 * the catalog schema. This is intentionally table-driven so league aliases
 * and standalone European database names cannot skip the repair.
 * @param {import('node:sqlite').DatabaseSync} db SQLite database connection.
 * @returns {void}
 */
export function up(db) {
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
	if (!tables.has('teams')) return;
	const columns = new Set(db.prepare('PRAGMA table_info(teams)').all().map((row) => row.name));
	if (columns.has('id') && !columns.has('abbreviation')) db.exec('ALTER TABLE teams ADD COLUMN abbreviation TEXT');
}

/**
 * SQLite column removal is not needed for this additive compatibility fix.
 * @param {import('node:sqlite').DatabaseSync} db SQLite database connection.
 * @returns {void}
 */
export function down(db) {
	void db;
}
