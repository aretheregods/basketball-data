const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS provider_player_identity_crosswalk (
	league_id TEXT NOT NULL,
	provider_namespace TEXT NOT NULL,
	provider_player_id TEXT NOT NULL,
	canonical_player_id TEXT NOT NULL,
	legacy_player_id TEXT NOT NULL,
	game_id TEXT NOT NULL,
	season_id TEXT NOT NULL,
	team_id TEXT NOT NULL,
	mapping_method TEXT NOT NULL,
	mapping_status TEXT NOT NULL CHECK (mapping_status = 'verified_exact_name'),
	source_capture_sha256 TEXT NOT NULL,
	PRIMARY KEY (league_id, provider_namespace, game_id, team_id, provider_player_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_crosswalk_legacy
	ON provider_player_identity_crosswalk (league_id, game_id, team_id, legacy_player_id);`;

/**
 * Add verified crosswalk rows to a caller-provided SQLite connection.
 * Caller is responsible for using a scratch/copy database, not a canonical archive.
 * @param {{exec:(sql:string)=>void,prepare:(sql:string)=>{run:(...args:unknown[])=>unknown}}} db
 * @param {Array<Record<string, unknown>>} mappings
 * @returns {{applied:number,ignored:number}}
 */
export function applyVerifiedPlayerCrosswalk(db, mappings) {
	const accepted = mappings.filter((row) => row.mapping_status === 'verified_exact_name'
		&& ['league_id', 'provider_namespace', 'provider_player_id', 'canonical_player_id', 'legacy_player_id', 'game_id', 'season_id', 'team_id', 'mapping_method', 'source_capture_sha256']
			.every((field) => row[field] !== null && row[field] !== undefined && String(row[field]) !== ''));
	db.exec('BEGIN IMMEDIATE');
	try {
		db.exec(CREATE_TABLE);
		const insert = db.prepare(`INSERT INTO provider_player_identity_crosswalk
			(league_id, provider_namespace, provider_player_id, canonical_player_id, legacy_player_id, game_id, season_id, team_id, mapping_method, mapping_status, source_capture_sha256)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified_exact_name', ?)
			ON CONFLICT (league_id, provider_namespace, game_id, team_id, provider_player_id) DO UPDATE SET
			canonical_player_id = excluded.canonical_player_id, legacy_player_id = excluded.legacy_player_id,
			season_id = excluded.season_id, mapping_method = excluded.mapping_method,
			source_capture_sha256 = excluded.source_capture_sha256`);
		for (const row of accepted) {
			insert.run(row.league_id, row.provider_namespace, row.provider_player_id, row.canonical_player_id,
				row.legacy_player_id, row.game_id, row.season_id, row.team_id, row.mapping_method, row.source_capture_sha256);
		}
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	return { applied: accepted.length, ignored: mappings.length - accepted.length };
}
