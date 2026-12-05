/**
 * @description Migration UP: records the provider's possession marker on PBP rows
 * and the source of every stint's possession count.
 *
 * A stint's ``possessions`` used to be inferred from the event counts
 * (``fga + 0.44 * fta - oreb + tov``) for every league. The WNBA 2026 feed
 * publishes the holding team on every action, so those stints can carry the
 * provider's own marker instead; ``possession_source`` says which one a row is.
 *
 * @param {import('node:sqlite').DatabaseSync} db - The node:sqlite database connection
 */
export function up(db) {
	const columns = (table) => new Set(
		db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name))
	);
	if (!columns('game_play_by_play').has('possession_team_id')) {
		db.exec('ALTER TABLE game_play_by_play ADD COLUMN possession_team_id TEXT;');
	}
	if (!columns('game_stints').has('possession_source')) {
		db.exec("ALTER TABLE game_stints ADD COLUMN possession_source TEXT NOT NULL DEFAULT 'formula-estimate';");
	}
}

/**
 * @description Migration DOWN: drops the provider possession columns again.
 * @param {import('node:sqlite').DatabaseSync} db - The node:sqlite database connection
 */
export function down(db) {
	for (const [table, column] of [['game_play_by_play', 'possession_team_id'], ['game_stints', 'possession_source']]) {
		const columns = new Set(
			db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name))
		);
		if (columns.has(column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column};`);
	}
}
