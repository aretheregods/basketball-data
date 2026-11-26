/**
 * Create the shared catalog tables for WNBA's ETL staging database.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} leagueId
 * @returns {void}
 */
export function up(db, leagueId = '') {
	if (String(leagueId).toLowerCase() !== 'wnba') return;
	const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
	if (hasTable('teams')) {
		const teamColumns = new Set(db.prepare('PRAGMA table_info(teams)').all().map((row) => row.name));
		if (teamColumns.has('team_id') && !teamColumns.has('id')) return;
	}
	db.exec(`
		CREATE TABLE IF NOT EXISTS competitions (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			type TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS teams (
			id TEXT PRIMARY KEY,
			canonical_name TEXT NOT NULL,
			country_code TEXT NOT NULL,
			abbreviation TEXT,
			primary_domestic_league_id TEXT REFERENCES competitions(id)
		);
		CREATE TABLE IF NOT EXISTS games (
			id TEXT PRIMARY KEY,
			competition_id TEXT NOT NULL REFERENCES competitions(id),
			season_id TEXT NOT NULL,
			game_date TEXT NOT NULL,
			home_team_id TEXT NOT NULL REFERENCES teams(id),
			away_team_id TEXT NOT NULL REFERENCES teams(id),
			home_score INTEGER,
			away_score INTEGER,
			event_type TEXT NOT NULL DEFAULT 'league_game',
			event_name TEXT,
			is_special_event INTEGER NOT NULL DEFAULT 0,
			game_state TEXT NOT NULL DEFAULT 'scheduled',
			scheduled_start TEXT
		);
	`);
	const teamColumns = new Set(db.prepare('PRAGMA table_info(teams)').all().map((row) => row.name));
	const gameColumns = new Set(db.prepare('PRAGMA table_info(games)').all().map((row) => row.name));
	if (!teamColumns.has('abbreviation')) db.exec('ALTER TABLE teams ADD COLUMN abbreviation TEXT');
	if (!gameColumns.has('game_state')) db.exec("ALTER TABLE games ADD COLUMN game_state TEXT NOT NULL DEFAULT 'scheduled'");
	if (!gameColumns.has('scheduled_start')) db.exec('ALTER TABLE games ADD COLUMN scheduled_start TEXT');
}
