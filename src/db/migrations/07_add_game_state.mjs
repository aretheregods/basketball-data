import { isEuropeanLeague } from '../europe_league_registry.mjs';

/** Adds an archive-owned pregame/final state to schedule catalogs. */
export function up(db, leagueId = '') {
	const normalizedLeague = String(leagueId).toLowerCase();
	if (!normalizedLeague.startsWith('europe') && !isEuropeanLeague(normalizedLeague) && !['nba', 'wnba', 'bleague', 'cba', 'nbl'].includes(normalizedLeague)) return;
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
	if (!tables.has('games')) return;
	const columns = new Set(db.prepare('PRAGMA table_info(games)').all().map(column => column.name));
	if (!columns.has('game_state')) db.exec("ALTER TABLE games ADD COLUMN game_state TEXT NOT NULL DEFAULT 'scheduled'");
}

export function down(db, leagueId = '') {
	void db;
	void leagueId;
}
