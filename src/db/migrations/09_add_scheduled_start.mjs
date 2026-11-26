import { isEuropeanLeague } from '../europe_league_registry.mjs';

/** Add provider-local scheduled UTC instants to archive game catalogs. */
export function up(db, leagueId = '') {
	const normalizedLeague = String(leagueId).toLowerCase();
	if (!normalizedLeague.startsWith('europe') && !isEuropeanLeague(normalizedLeague) && !['nba', 'wnba', 'bleague', 'cba', 'nbl'].includes(normalizedLeague)) return;
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
	if (!tables.has('games')) return;
	const columns = new Set(db.prepare('PRAGMA table_info(games)').all().map((row) => row.name));
	if (columns.has('id') && !columns.has('scheduled_start')) db.exec('ALTER TABLE games ADD COLUMN scheduled_start TEXT');
}

export function down(db, leagueId = '') {
	void db;
	void leagueId;
}
