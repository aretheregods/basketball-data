/**
 * @description Adds nullable provider and shot/assist lineage fields to normalized PBP rows.
 * @param {import('node:sqlite').DatabaseSync} db - The node:sqlite database connection
 * @returns {void}
 */
export function up(db) {
	const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='game_play_by_play'").get();
	if (!exists) return;
	const existing = new Set(db.prepare('PRAGMA table_info(game_play_by_play)').all().map(column => column.name));
	const additions = [
		['source_action_id', 'TEXT'],
		['source_provider', 'TEXT'],
		['transform_version', 'TEXT'],
		['shot_value', 'REAL'],
		['shot_result', 'TEXT'],
		['assist_player_id', 'TEXT'],
		['assist_player_name', 'TEXT']
	];
	for (const [name, type] of additions) {
		if (!existing.has(name)) db.exec(`ALTER TABLE game_play_by_play ADD COLUMN ${name} ${type}`);
	}
	db.exec('CREATE INDEX IF NOT EXISTS idx_pbp_source_provider ON game_play_by_play(source_provider, transform_version)');
}

/**
 * @description Additive lineage fields are retained on downgrade to avoid destructive data loss.
 * @param {import('node:sqlite').DatabaseSync} db - The node:sqlite database connection
 * @returns {void}
 */
export function down(db) {
	// SQLite downgrade intentionally preserves additive metadata columns.
}
