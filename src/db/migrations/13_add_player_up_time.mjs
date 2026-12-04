/**
 * @description Migration UP: adds the exact played-seconds field the CBA box score publishes.
 * The unified box schema keeps `min` as a 1-decimal minute string, which is lossy by up to
 * 3 seconds; reconstructing a period-start five from the substitution log needs the exact
 * provider value, so it is stored alongside rather than derived.
 * @param {import('node:sqlite').DatabaseSync} db - League database
 * @param {string} [leagueId=''] - League identifier
 * @returns {void}
 */
export function up(db, leagueId = '') {
	if (!String(leagueId).toLowerCase().startsWith('cba')) return;
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
	if (!tables.has('player_game_stats')) return;
	const columns = new Set(db.prepare('PRAGMA table_info(player_game_stats)').all().map(column => column.name));
	if (!columns.has('up_time')) db.exec('ALTER TABLE player_game_stats ADD COLUMN up_time REAL');
}

/**
 * @description Migration DOWN: SQLite cannot drop a column on older engines, so `up_time`
 * is left in place. The loader only writes it for CBA rows.
 * @param {import('node:sqlite').DatabaseSync} db - League database
 * @param {string} [leagueId=''] - League identifier
 * @returns {void}
 */
export function down(db, leagueId = '') {
	void db;
	void leagueId;
}
