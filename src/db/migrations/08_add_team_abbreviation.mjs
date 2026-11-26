/** Add canonical abbreviations to catalog teams for schedule-only API games. */
export function up(db, leagueId = '') {
	const normalizedLeague = String(leagueId).toLowerCase();
	if (!normalizedLeague.startsWith('europe') && !['nba', 'wnba', 'bleague', 'cba', 'nbl'].includes(normalizedLeague)) return;
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
	if (!tables.has('teams')) return;
	const columns = new Set(db.prepare('PRAGMA table_info(teams)').all().map((row) => row.name));
	if (columns.has('id') && !columns.has('abbreviation')) db.exec('ALTER TABLE teams ADD COLUMN abbreviation TEXT');
}

export function down(db, leagueId = '') {
	void db;
	void leagueId;
}
