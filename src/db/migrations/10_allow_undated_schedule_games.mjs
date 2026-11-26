import { isEuropeanLeague } from '../europe_league_registry.mjs';

/** Allow an official schedule fixture to remain stored when its source omits the date. */
export function up(db, leagueId = '') {
	const normalizedLeague = String(leagueId).toLowerCase();
	if (!isEuropeanLeague(normalizedLeague)) return;
	const columns = db.prepare('PRAGMA table_info(games)').all();
	const dateColumn = columns.find((column) => column.name === 'game_date');
	if (!dateColumn?.notnull) return;
	const names = new Set(columns.map((column) => column.name));
	const expression = (name, fallback) => names.has(name) ? `\`${name}\`` : fallback;
	db.exec(`
		CREATE TABLE games_nullable_date (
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
			game_state TEXT NOT NULL DEFAULT 'scheduled',
			scheduled_start TEXT
		);
		INSERT INTO games_nullable_date
		SELECT id,competition_id,season_id,game_date,home_team_id,away_team_id,home_score,away_score,
			${expression('event_type', "'league_game'")},${expression('event_name', 'NULL')},
			${expression('is_special_event', '0')},${expression('game_state', "'scheduled'")},
			${expression('scheduled_start', 'NULL')} FROM games;
		DROP TABLE games;
		ALTER TABLE games_nullable_date RENAME TO games;
	`);
}

export function down(db, leagueId = '') {
	void db;
	void leagueId;
}
