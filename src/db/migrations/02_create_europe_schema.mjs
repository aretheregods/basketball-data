import { isEuropeanLeague } from '../europe_league_registry.mjs';

/**
 * @description Migration UP: Creates the competitions, teams, team_aliases, players, and games tables for a European league database.
 * These tables are only created for European league databases (identified by leagueId).
 * @param {import('node:sqlite').DatabaseSync} db - The node:sqlite database connection
 * @param {string} [leagueId=''] - The league identifier (e.g. 'euroleague', 'acb')
 */
export function up(db, leagueId = '') {
	// This catalog is needed by Europe and NBA. Other standalone leagues continue
	// to use their existing box score tables only.
	const normalizedLeagueId = String(leagueId || '').toLowerCase();
	if (!normalizedLeagueId || (!normalizedLeagueId.startsWith('europe') && !isEuropeanLeague(normalizedLeagueId) && !['nba', 'wnba', 'bleague', 'cba', 'nbl'].includes(normalizedLeagueId))) {
		return;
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

		CREATE TABLE IF NOT EXISTS team_aliases (
			alias TEXT PRIMARY KEY,
			team_id TEXT NOT NULL REFERENCES teams(id)
		);

		CREATE TABLE IF NOT EXISTS players (
			id TEXT PRIMARY KEY,
			canonical_name TEXT NOT NULL,
			normalized_name TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS games (
			id TEXT PRIMARY KEY,
			competition_id TEXT NOT NULL REFERENCES competitions(id),
			season_id TEXT NOT NULL,
			game_date TEXT,
			home_team_id TEXT NOT NULL REFERENCES teams(id),
			away_team_id TEXT NOT NULL REFERENCES teams(id),
			home_score INTEGER,
			away_score INTEGER,
			event_type TEXT NOT NULL DEFAULT 'league_game',
			event_name TEXT,
			is_special_event INTEGER NOT NULL DEFAULT 0,
			game_state TEXT NOT NULL DEFAULT 'scheduled'
		);
	`);
	const gameColumns = db.prepare('PRAGMA table_info(games)').all();
	const teamColumns = db.prepare('PRAGMA table_info(teams)').all();
	if (!teamColumns.some(column => column.name === 'abbreviation')) db.exec('ALTER TABLE teams ADD COLUMN abbreviation TEXT');
	if (!gameColumns.some(column => column.name === 'event_type')) db.exec("ALTER TABLE games ADD COLUMN event_type TEXT NOT NULL DEFAULT 'league_game'");
	if (!gameColumns.some(column => column.name === 'event_name')) db.exec('ALTER TABLE games ADD COLUMN event_name TEXT');
	if (!gameColumns.some(column => column.name === 'is_special_event')) db.exec('ALTER TABLE games ADD COLUMN is_special_event INTEGER NOT NULL DEFAULT 0');
	if (!gameColumns.some(column => column.name === 'game_state')) db.exec("ALTER TABLE games ADD COLUMN game_state TEXT NOT NULL DEFAULT 'scheduled'");
	if (!gameColumns.some(column => column.name === 'scheduled_start')) db.exec('ALTER TABLE games ADD COLUMN scheduled_start TEXT');
}
/**
 * @description Migration DOWN: Drops the European tables.
 * @param {import('node:sqlite').DatabaseSync} db - The node:sqlite database connection
 * @param {string} [leagueId=''] - The league identifier
 */
export function down(db, leagueId = '') {
	if (!leagueId) {
		return;
	}

	db.exec(`
		DROP TABLE IF EXISTS games;
		DROP TABLE IF EXISTS players;
		DROP TABLE IF EXISTS team_aliases;
		DROP TABLE IF EXISTS teams;
		DROP TABLE IF EXISTS competitions;
	`);
}
