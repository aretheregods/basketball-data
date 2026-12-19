import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** @typedef {{id: string, name: string, type: string}} CatalogCompetition */
/** @typedef {{id: string, canonical_name: string, country_code: string, primary_domestic_league_id: string|null, abbreviation?: string|null}} CatalogTeam */
/** @typedef {{id: string, competition_id: string, season_id: string, game_date: string|null, home_team_id: string, away_team_id: string, home_score: number|null, away_score: number|null, event_type: string, event_name: string|null, is_special_event: number, game_state?: string, scheduled_start?: string|null}} CatalogGame */

/**
 * @description Quotes a value as a SQLite string literal for a Wrangler SQL file.
 * @param {unknown} value - Value to encode.
 * @returns {string} SQLite literal.
 */
function sqlLiteral(value) {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
	if (typeof value === 'boolean') return value ? '1' : '0';
	return `'${String(value).replaceAll("'", "''")}'`;
}

/**
 * @description Builds deterministic idempotent upserts for the shared schedule catalog.
 * Existing game scores and live-state columns are intentionally excluded from conflict updates.
 * @param {{competitions: CatalogCompetition[], teams: CatalogTeam[], games: CatalogGame[]}} catalog - Catalog rows.
 * @returns {{sql: string, counts: {competitions: number, teams: number, games: number, skippedGames: number}, sourceVersion: string}} SQL and audit summary.
 */
export function buildScheduleCatalogSync(catalog) {
	const competitions = new Map();
	for (const row of catalog.competitions || []) {
		if (row?.id) competitions.set(String(row.id), {
			id: String(row.id), name: String(row.name || row.id), type: String(row.type || 'league'),
		});
	}
	const teams = new Map();
	for (const row of catalog.teams || []) {
		if (row?.id !== undefined && row?.id !== null) teams.set(String(row.id), {
			id: String(row.id), canonical_name: String(row.canonical_name || row.id),
			country_code: String(row.country_code || ''),
			primary_domestic_league_id: row.primary_domestic_league_id ? String(row.primary_domestic_league_id) : null,
			abbreviation: row.abbreviation ? String(row.abbreviation) : null,
		});
	}
	const validGames = [];
	let skippedGames = 0;
	for (const row of catalog.games || []) {
		const scoreValue = (value) => value === null || value === undefined || value === ''
			? null
			: Number.isFinite(Number(value)) ? Number(value) : null;
		const game = {
			id: String(row.id || ''), competition_id: String(row.competition_id || ''),
			season_id: String(row.season_id || ''), game_date: row.game_date ? String(row.game_date) : null,
			home_team_id: String(row.home_team_id || ''), away_team_id: String(row.away_team_id || ''),
			home_score: scoreValue(row.home_score), away_score: scoreValue(row.away_score),
			event_type: String(row.event_type || 'league_game'), event_name: row.event_name ? String(row.event_name) : null,
			is_special_event: Number(row.is_special_event) ? 1 : 0,
			game_state: ['scheduled', 'live', 'final', 'forfeit', 'postponed', 'cancelled'].includes(String(row.game_state)) ? String(row.game_state) : 'scheduled',
			scheduled_start: row.scheduled_start ? String(row.scheduled_start) : null,
		};
		if (!game.id || !game.competition_id || !game.season_id ||
			!game.home_team_id || !game.away_team_id || !teams.has(game.home_team_id) || !teams.has(game.away_team_id)) {
			skippedGames++;
			continue;
		}
		if (!competitions.has(game.competition_id)) competitions.set(game.competition_id, {
			id: game.competition_id, name: game.competition_id, type: 'league',
		});
		validGames.push(game);
	}
	const requiredTeamIds = new Set(validGames.flatMap((game) => [game.home_team_id, game.away_team_id]));
	const orderedTeams = [...teams.values()].filter((row) => requiredTeamIds.has(row.id)).sort((a, b) => a.id.localeCompare(b.id));
	const requiredCompetitionIds = new Set(validGames.map((game) => game.competition_id));
	for (const team of orderedTeams) {
		const primaryLeagueId = team.primary_domestic_league_id;
		if (!primaryLeagueId) continue;
		requiredCompetitionIds.add(primaryLeagueId);
		if (!competitions.has(primaryLeagueId)) competitions.set(primaryLeagueId, {
			id: primaryLeagueId, name: primaryLeagueId, type: 'league',
		});
	}
	const orderedRequiredCompetitions = [...competitions.values()]
		.filter((row) => requiredCompetitionIds.has(row.id))
		.sort((a, b) => a.id.localeCompare(b.id));
	validGames.sort((a, b) => String(a.game_date || '').localeCompare(String(b.game_date || '')) || a.id.localeCompare(b.id));
	const statements = [];
	for (const row of orderedRequiredCompetitions) statements.push(
		`INSERT INTO competitions (id,name,type) VALUES (${sqlLiteral(row.id)},${sqlLiteral(row.name)},${sqlLiteral(row.type)}) ` +
		`ON CONFLICT(id) DO UPDATE SET name=excluded.name,type=excluded.type ` +
		`WHERE competitions.name IS NOT excluded.name OR competitions.type IS NOT excluded.type;`,
	);
	for (const row of orderedTeams) statements.push(
		`INSERT INTO teams (id,canonical_name,country_code,primary_domestic_league_id,abbreviation) VALUES (` +
		`${sqlLiteral(row.id)},${sqlLiteral(row.canonical_name)},${sqlLiteral(row.country_code)},${sqlLiteral(row.primary_domestic_league_id)},${sqlLiteral(row.abbreviation)}) ` +
		`ON CONFLICT(id) DO UPDATE SET canonical_name=excluded.canonical_name,country_code=excluded.country_code,` +
		`primary_domestic_league_id=excluded.primary_domestic_league_id,abbreviation=COALESCE(excluded.abbreviation,teams.abbreviation) ` +
		`WHERE teams.canonical_name IS NOT excluded.canonical_name OR teams.country_code IS NOT excluded.country_code ` +
		`OR teams.primary_domestic_league_id IS NOT excluded.primary_domestic_league_id ` +
		`OR (excluded.abbreviation IS NOT NULL AND teams.abbreviation IS NOT excluded.abbreviation);`,
	);
	for (const row of validGames) statements.push(
		`INSERT INTO games (id,competition_id,season_id,game_date,home_team_id,away_team_id,home_score,away_score,event_type,event_name,is_special_event,game_state,scheduled_start) VALUES (` +
		`${sqlLiteral(row.id)},${sqlLiteral(row.competition_id)},${sqlLiteral(row.season_id)},${sqlLiteral(row.game_date)},` +
		`${sqlLiteral(row.home_team_id)},${sqlLiteral(row.away_team_id)},${sqlLiteral(row.home_score)},${sqlLiteral(row.away_score)},` +
		`${sqlLiteral(row.event_type)},${sqlLiteral(row.event_name)},${sqlLiteral(row.is_special_event)},${sqlLiteral(row.game_state)},${sqlLiteral(row.scheduled_start)}) ` +
		`ON CONFLICT(id) DO UPDATE SET competition_id=excluded.competition_id,season_id=excluded.season_id,` +
		`game_date=excluded.game_date,home_team_id=excluded.home_team_id,away_team_id=excluded.away_team_id,` +
		`event_type=excluded.event_type,event_name=excluded.event_name,is_special_event=excluded.is_special_event,` +
		`game_state=CASE WHEN excluded.game_state IN ('final','forfeit') THEN excluded.game_state ELSE games.game_state END,scheduled_start=COALESCE(excluded.scheduled_start,games.scheduled_start) ` +
		`WHERE games.competition_id IS NOT excluded.competition_id OR games.season_id IS NOT excluded.season_id ` +
		`OR games.game_date IS NOT excluded.game_date OR games.home_team_id IS NOT excluded.home_team_id ` +
		`OR games.away_team_id IS NOT excluded.away_team_id OR games.event_type IS NOT excluded.event_type ` +
		`OR games.event_name IS NOT excluded.event_name OR games.is_special_event IS NOT excluded.is_special_event ` +
		`OR (excluded.game_state IN ('final','forfeit') AND games.game_state IS NOT excluded.game_state) ` +
		`OR (excluded.scheduled_start IS NOT NULL AND games.scheduled_start IS NOT excluded.scheduled_start);`,
	);
	const normalized = { competitions: orderedRequiredCompetitions, teams: orderedTeams, games: validGames };
	return {
		sql: statements.join('\n'),
		records: normalized,
		counts: { competitions: orderedRequiredCompetitions.length, teams: orderedTeams.length, games: validGames.length, skippedGames },
		sourceVersion: createHash('sha256').update(JSON.stringify(normalized)).digest('hex'),
	};
}

/**
 * @description Compares a deterministic schedule catalog version with the last accepted
 * published version, so unchanged catalog content is never exported or chunked again.
 * @param {{sourceVersion?: string}|null} catalogSync - Built catalog sync result, if any.
 * @param {string|null|undefined} publishedSourceVersion - Last accepted published version.
 * @returns {{changed: boolean, sourceVersion: string|null, publishedVersion: string|null}}
 */
export function compareScheduleCatalogVersion(catalogSync, publishedSourceVersion = null) {
	const sourceVersion = catalogSync?.sourceVersion ?? null;
	const publishedVersion = publishedSourceVersion ?? null;
	return {
		changed: Boolean(sourceVersion && sourceVersion !== publishedVersion),
		sourceVersion,
		publishedVersion,
	};
}

/**
 * @description Reads one season's schedule catalog from an ETL SQLite database when present.
 * @param {import('node:sqlite').DatabaseSync} db - Local league database.
 * @param {string|number} season - Season key used in `games.season_id`.
 * @param {string} [leagueId=''] - ETL league key; only NBA adds the official raw fixture catalog.
 * @param {string} [root=process.cwd()] - ETL repository root containing raw schedule caches.
 * @returns {{available: boolean, games: CatalogGame[], teams: CatalogTeam[], competitions: CatalogCompetition[]}} Normalized local catalog.
 */
export function readScheduleCatalog(db, season, leagueId = '', root = process.cwd()) {
	const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
	if (!hasTable('games')) return { available: false, games: [], teams: [], competitions: [] };
	const columns = new Set(db.prepare('PRAGMA table_info(games)').all().map((column) => column.name));
	const required = ['id', 'competition_id', 'season_id', 'game_date', 'home_team_id', 'away_team_id'];
	if (required.some((column) => !columns.has(column))) return { available: false, games: [], teams: [], competitions: [] };
	const gameColumn = (name, fallback) => columns.has(name) ? `\`${name}\`` : fallback;
	const querySeason = String(leagueId).toLowerCase() === 'wnba' ? `WNBA${season}` : String(season);
	const finalEvidence = [];
	if (hasTable('team_game_stats')) {
		finalEvidence.push("(SELECT COUNT(DISTINCT s.team_id) FROM team_game_stats s WHERE s.game_id=games.id)>=2");
	}
	if (hasTable('game_play_by_play')) {
		finalEvidence.push('EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=games.id)');
	}
	if (hasTable('game_stints')) {
		finalEvidence.push('EXISTS (SELECT 1 FROM game_stints s WHERE s.game_id=games.id)');
	}
	const stateValue = `COALESCE(${gameColumn('game_state', "'scheduled'")},'scheduled')`;
	const hasScores = `${gameColumn('home_score', 'NULL')} IS NOT NULL AND ${gameColumn('away_score', 'NULL')} IS NOT NULL`;
	const stateExpression = finalEvidence.length
		? `CASE WHEN ${stateValue}='scheduled' AND ${hasScores} AND (${finalEvidence.join(' OR ')}) THEN 'final' ELSE ${stateValue} END`
		: stateValue;
	const databaseGames = db.prepare(
		 `SELECT id,competition_id,season_id,game_date,home_team_id,away_team_id,
		 ${gameColumn('home_score', 'NULL')} AS home_score,${gameColumn('away_score', 'NULL')} AS away_score,
		 COALESCE(${gameColumn('event_type', "'league_game'")},'league_game') AS event_type,
		 ${gameColumn('event_name', 'NULL')} AS event_name,
		 COALESCE(${gameColumn('is_special_event', '0')},0) AS is_special_event,
		 ${stateExpression} AS game_state,
		 ${gameColumn('scheduled_start', 'NULL')} AS scheduled_start
		 FROM games WHERE season_id=? ORDER BY game_date,id`,
	).all(querySeason);
	const normalizedLeague = String(leagueId).toLowerCase();
	const schedule = normalizedLeague === 'nba'
		? readOfficialNbaSchedule(root, season)
		: normalizedLeague === 'wnba'
			? readCachedWnbaSchedule(root, season)
			: normalizedLeague === 'korisliiga'
				? readKorisliigaSchedule(root, season)
			: { games: [], teams: [] };
	const gamesById = new Map(databaseGames.map((game) => [String(game.id), game]));
	for (const scheduledGame of schedule.games) {
		const existing = gamesById.get(scheduledGame.id);
		gamesById.set(scheduledGame.id, existing ? {
			...scheduledGame,
			home_score: existing.home_score ?? scheduledGame.home_score,
			away_score: existing.away_score ?? scheduledGame.away_score,
			scheduled_start: existing.scheduled_start ?? scheduledGame.scheduled_start,
			event_type: existing.event_type || scheduledGame.event_type,
			event_name: existing.event_name ?? scheduledGame.event_name,
			is_special_event: Number(existing.is_special_event) || scheduledGame.is_special_event,
		} : scheduledGame);
	}
	const games = [...gamesById.values()].sort((a, b) =>
		 String(a.game_date || '').localeCompare(String(b.game_date || '')) || String(a.id).localeCompare(String(b.id)));
	const teamIds = [...new Set(games.flatMap((game) => [String(game.home_team_id), String(game.away_team_id)]))];
	let teams = [];
	if (teamIds.length && hasTable('teams')) {
		const teamColumns = new Set(db.prepare('PRAGMA table_info(teams)').all().map((column) => column.name));
		if (!teamColumns.has('id')) return { available: true, games, teams: [], competitions: [] };
		const teamColumn = (name, fallback) => teamColumns.has(name) ? `\`${name}\`` : fallback;
		const placeholders = teamIds.map(() => '?').join(',');
		teams = db.prepare(
			`SELECT CAST(id AS TEXT) AS id,${teamColumn('canonical_name', 'CAST(id AS TEXT)')} AS canonical_name,
			 ${teamColumn('country_code', "''")} AS country_code,
			 ${teamColumn('primary_domestic_league_id', 'NULL')} AS primary_domestic_league_id,
			 ${teamColumn('abbreviation', 'NULL')} AS abbreviation
			 FROM teams WHERE CAST(id AS TEXT) IN (${placeholders})`,
		).all(...teamIds);
	}
	if (teamIds.length && hasTable('team_game_stats')) {
		const known = new Set(teams.map((team) => String(team.id)));
		const missing = teamIds.filter((id) => !known.has(id));
		if (missing.length) {
			const placeholders = missing.map(() => '?').join(',');
			const fallback = db.prepare(
				`SELECT CAST(team_id AS TEXT) AS id,MAX(team_name) AS canonical_name,'' AS country_code,
				 MAX(team_abbreviation) AS abbreviation,
				 MAX(league) AS primary_domestic_league_id FROM team_game_stats WHERE CAST(team_id AS TEXT) IN (${placeholders}) GROUP BY team_id`,
			).all(...missing);
			teams = [...teams, ...fallback];
		}
	}
	const knownTeamIds = new Set(teams.map((team) => String(team.id)));
	for (const team of schedule.teams) {
		if (knownTeamIds.has(team.id)) continue;
		teams.push(team);
		knownTeamIds.add(team.id);
	}
	const competitionIds = [...new Set([...games.map((game) => String(game.competition_id)), ...teams.map((team) => String(team.primary_domestic_league_id || '')).filter(Boolean)])];
	let competitions = [];
	if (competitionIds.length && hasTable('competitions')) {
		const competitionColumns = new Set(db.prepare('PRAGMA table_info(competitions)').all().map((column) => column.name));
		if (!competitionColumns.has('id')) return { available: true, games, teams, competitions: [] };
		const competitionColumn = (name, fallback) => competitionColumns.has(name) ? `\`${name}\`` : fallback;
		const placeholders = competitionIds.map(() => '?').join(',');
		competitions = db.prepare(
			`SELECT id,${competitionColumn('name', 'CAST(id AS TEXT)')} AS name,
			 ${competitionColumn('type', "'league'")} AS type
			 FROM competitions WHERE id IN (${placeholders})`,
		).all(...competitionIds);
	}
	for (const id of competitionIds) {
		if (!competitions.some((row) => String(row.id) === id)) competitions.push({ id, name: id === 'wnba' ? "Women's National Basketball Association" : id, type: 'league' });
	}
	return { available: true, games, teams, competitions };
}

/**
 * @description Reads official NBA fixtures so upcoming games receive canonical NBA IDs in Stage 4 imports.
 * The official schedule is identity/catalog input only; in-progress scores and live state remain Worker-owned.
 * @param {string} root - ETL repository root containing the raw NBA schedule cache.
 * @param {string|number} season - Season key used by the schedule cache.
 * @returns {{games: CatalogGame[], teams: CatalogTeam[]}} Official schedule rows and team identity fallbacks.
 */
function readOfficialNbaSchedule(root, season) {
	const filePath = path.resolve(root, 'data/raw/nba', `schedule_${season}.json`);
	try {
		const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
		const sourceGames = [];
		if (Array.isArray(payload?.leagueSchedule?.gameDates)) {
			for (const date of payload.leagueSchedule.gameDates) {
				if (Array.isArray(date?.games)) sourceGames.push(...date.games);
			}
		} else if (Array.isArray(payload?.lscd)) {
			for (const month of payload.lscd) {
				if (Array.isArray(month?.mscd?.g)) sourceGames.push(...month.mscd.g);
			}
		} else {
			return { games: [], teams: [] };
		}
		const gamesById = new Map();
		const teamsById = new Map();
		for (const source of sourceGames) {
			const id = String(source?.gameId ?? source?.gid ?? '');
		const gameDate = nbaScheduleGameDate(source);
			const homePayload = source?.homeTeam ?? source?.h;
			const awayPayload = source?.awayTeam ?? source?.v;
			const home = nbaScheduleTeam(homePayload);
			const away = nbaScheduleTeam(awayPayload);
			if (!/^\d{10}$/.test(id) || !gameDate || !home || !away) continue;
			teamsById.set(home.id, home);
			teamsById.set(away.id, away);
			const isFinal = Number(source.gameStatus) === 3;
			const label = typeof source.gameLabel === 'string' && source.gameLabel.trim()
				? source.gameLabel.trim()
				: null;
			gamesById.set(id, {
				id,
				competition_id: 'nba',
				season_id: String(season),
				game_date: gameDate,
				home_team_id: home.id,
				away_team_id: away.id,
				home_score: isFinal ? nbaScheduleScore(homePayload.score ?? homePayload.s) : null,
				away_score: isFinal ? nbaScheduleScore(awayPayload.score ?? awayPayload.s) : null,
				event_type: 'league_game',
				event_name: label,
				is_special_event: Number(Boolean(label)),
				game_state: isFinal ? 'final' : 'scheduled',
				scheduled_start: validDateTime(source.gameDateTimeUTC ?? source.gameDateUTC),
			});
		}
		return {
			games: [...gamesById.values()],
			teams: [...teamsById.values()],
		};
	} catch {
		return { games: [], teams: [] };
	}
}

/**
 * Read the WNBA schedule cache. Game dates are retained as source-local calendar dates.
 * @param {string} root ETL repository root.
 * @param {string|number} season Requested WNBA season year.
 * @returns {{games: CatalogGame[], teams: CatalogTeam[]}} Normalized schedule rows.
 */
function readCachedWnbaSchedule(root, season) {
	const filePath = path.resolve(root, 'data/raw/wnba', `schedule_${season}.json`);
	try {
		const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
		const sourceGames = Array.isArray(payload?.lscd)
			? payload.lscd.flatMap((month) => month?.mscd?.g || [])
			: Array.isArray(payload?.leagueSchedule?.gameDates)
				? payload.leagueSchedule.gameDates.flatMap((date) => (date?.games || []).map((game) => ({ ...game, _scheduleDate: date.gameDate })))
				: [];
		const games = new Map();
		const teams = new Map();
		for (const source of sourceGames) {
			const id = String(source?.gid ?? source?.gameId ?? '');
			const dateValue = source?.gdte ?? source?.gameDateUTC ?? source?.gameDateTimeUTC ?? source?.gameDateEst ?? source?._scheduleDate;
			const gameDate = String(dateValue ?? '').slice(0, 10);
			const homePayload = source?.h ?? source?.homeTeam;
			const awayPayload = source?.v ?? source?.awayTeam;
			const home = wnbaScheduleTeam(homePayload);
			const away = wnbaScheduleTeam(awayPayload);
			if (!/^\d{10}$/.test(id) || !/^\d{4}-\d{2}-\d{2}$/.test(gameDate) || !home || !away) continue;
			teams.set(home.id, home);
			teams.set(away.id, away);
			const final = Number(source?.st ?? source?.gameStatus) === 3 || /final/i.test(String(source?.stt ?? source?.gameStatusText ?? ''));
			const postponed = String(source?.postponedStatus ?? '').toUpperCase() === 'Y';
			games.set(id, {
				id, competition_id: 'wnba', season_id: `WNBA${season}`, game_date: gameDate,
				home_team_id: home.id, away_team_id: away.id,
				home_score: final ? catalogScore(homePayload?.s ?? homePayload?.score) : null,
				away_score: final ? catalogScore(awayPayload?.s ?? awayPayload?.score) : null,
				event_type: 'league_game', event_name: null, is_special_event: 0,
			// The provider can retain a stale postponed flag on a fixture that was later played.
			// An authoritative final status and score take precedence; retain the flag in source data.
			game_state: final ? 'final' : postponed ? 'postponed' : 'scheduled',
				scheduled_start: validDateTime(source?.gameDateTimeUTC ?? source?.gameDateUTC),
			});
		}
		return { games: [...games.values()], teams: [...teams.values()] };
	} catch {
		return { games: [], teams: [] };
	}
}

/** Read only dated official Finnish fixtures; incomplete placeholders stay in the raw source snapshot. */
function readKorisliigaSchedule(root, season) {
	const filePath = path.resolve(root, 'data/raw/europe', `schedule_korisliiga_${season}.json`);
	try {
		const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
		const sourceGames = Array.isArray(payload?.games) ? payload.games : [];
		const sourceTeams = Array.isArray(payload?.teams) ? payload.teams : [];
		const canonicalByPublicId = new Map();
		const teamsByPublicId = new Map(sourceTeams.map((team) => {
			const publicId = String(team.public_id);
			const canonicalName = String(team.name_en || team.name_fi || publicId);
			const sourceCode = String(team.code3_en || team.code3_fi || '').trim().toLowerCase();
			const canonicalId = normalizeTeamId(canonicalName) || sourceCode || publicId;
			canonicalByPublicId.set(publicId, canonicalId);
			return [publicId, {
			id: canonicalId, canonical_name: canonicalName,
			country_code: 'FI', primary_domestic_league_id: null,
			abbreviation: String(team.code3_en || team.code3_fi || '').trim().toUpperCase() || null,
		}];
		}));
		const games = [];
		for (const source of sourceGames) {
			const homeSourceId = String(source?.team_a_public_id || '');
			const awaySourceId = String(source?.team_b_public_id || '');
			const homeId = canonicalByPublicId.get(homeSourceId) || '';
			const awayId = canonicalByPublicId.get(awaySourceId) || '';
			if (!source?.game_public_id || !homeId || !awayId) continue;
			const final = String(source.status || '').toUpperCase() === 'CONFIRMED';
			const sourceTime = String(source.time || '');
			const gameDate = sourceTime ? helsinkiDate(sourceTime) : null;
			// Incomplete placeholders remain in raw source storage, not the served catalog.
			if (!gameDate) continue;
			games.push({
				id: `F${season}_${source.game_public_id}`, competition_id: 'korisliiga', season_id: String(season),
				game_date: gameDate, home_team_id: homeId, away_team_id: awayId,
				home_score: final ? catalogScore(source.score_a) : null,
				away_score: final ? catalogScore(source.score_b) : null,
				event_type: 'league_game', event_name: null, is_special_event: 0,
				game_state: final ? 'final' : 'scheduled',
				scheduled_start: /^\d{4}-\d{2}-\d{2}T/.test(sourceTime) ? validDateTime(sourceTime) : null,
			});
		}
		return { games, teams: [...teamsByPublicId.values()] };
	} catch {
		return { games: [], teams: [] };
	}
}

function normalizeTeamId(value) {
	return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
		.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function helsinkiDate(value) {
	const date = new Date(String(value));
	if (!Number.isFinite(date.getTime())) return null;
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Europe/Helsinki', year: 'numeric', month: '2-digit', day: '2-digit',
	}).formatToParts(date);
	const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
	return `${fields.year}-${fields.month}-${fields.day}`;
}

function wnbaScheduleTeam(value) {
	if (!value || typeof value !== 'object') return null;
	const id = String(value.tid ?? value.teamId ?? '');
	if (!id) return null;
	const name = [value.tc, value.tn].filter(Boolean).join(' ').trim() || value.teamName || value.teamTricode || value.ta || id;
	return { id, canonical_name: String(name), country_code: 'US', primary_domestic_league_id: 'wnba', abbreviation: String(value.ta ?? value.teamTricode ?? value.tricode ?? '') || null };
}

function validDateTime(value) {
	if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
	return new Date(value).toISOString();
}

function catalogScore(value) {
	if (value === null || value === undefined || value === '') return null;
	const score = Number(value);
	return Number.isFinite(score) ? score : null;
}

/**
 * @param {unknown} value - Schedule team payload.
 * @returns {CatalogTeam|null} Normalized official NBA team identity.
 */
function nbaScheduleTeam(value) {
	if (!value || typeof value !== 'object') return null;
	const team = /** @type {Record<string, unknown>} */ (value);
	const id = String(team.teamId ?? team.tid ?? '');
	if (!/^\d+$/.test(id)) return null;
	const cityValue = team.teamCity ?? team.tc;
	const nameValue = team.teamName ?? team.tn;
	const city = typeof cityValue === 'string' ? cityValue.trim() : '';
	const name = typeof nameValue === 'string' ? nameValue.trim() : '';
	return {
		id,
		canonical_name: [city, name].filter(Boolean).join(' ') || id,
		country_code: 'US',
		primary_domestic_league_id: 'nba',
		abbreviation: String(team.teamTricode ?? team.teamAbbreviation ?? team.tricode ?? '') || null,
	};
}

/**
 * @param {unknown} value - Schedule score payload.
 * @returns {number|null} Final score or null when no final score is available.
 */
function nbaScheduleScore(value) {
	if (value === null || value === undefined || value === '') return null;
	const score = Number(value);
	return Number.isFinite(score) ? score : null;
}

/**
 * @param {Record<string, unknown>} game - Official NBA schedule game payload.
 * @returns {string} ISO calendar date or an empty string when invalid.
 */
function nbaScheduleGameDate(game) {
	for (const value of [game.gameDateEst, game.gameDateUTC, game.gameDateTimeUTC, game.gameDate, game.gdte]) {
		if (typeof value !== 'string') continue;
		const isoDate = /^(\d{4}-\d{2}-\d{2})/.exec(value)?.[1];
		if (isoDate) return isoDate;
		const monthDayYear = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(value);
		if (monthDayYear) return `${monthDayYear[3]}-${monthDayYear[1].padStart(2, '0')}-${monthDayYear[2].padStart(2, '0')}`;
	}
	return '';
}

/** D1 environments a sync may target. Anything else is rejected rather than guessed. */
export const D1_ENVIRONMENTS = Object.freeze(['production', 'staging']);

/**
 * @description Resolves the service D1 target using explicit override, environment, then league map.
 *
 * A staging request never falls back to a production database: a league with no `staging`
 * entry throws, because publishing preview rows over live data is worse than failing.
 * @param {string} leagueId - ETL league or split-competition key.
 * @param {string|undefined} override - Explicit CLI target.
 * @param {string} [configPath] - Optional D1 target map path.
 * @param {string} [environment] - `production` (default) or `staging`; `D1_TARGET_ENV` when omitted.
 * @returns {string} D1 database name.
 */
export function resolveD1DatabaseName(
	leagueId,
	override,
	configPath = path.resolve('config/d1_targets.json'),
	environment = process.env.D1_TARGET_ENV ?? 'production',
) {
	if (override) return override;
	if (process.env.D1_DATABASE_NAME) return process.env.D1_DATABASE_NAME;
	const selected = String(environment).trim().toLowerCase() || 'production';
	if (!D1_ENVIRONMENTS.includes(selected)) {
		throw new Error(`D1_TARGET_ENV must be one of ${D1_ENVIRONMENTS.join(', ')} (got "${environment}").`);
	}
	let config = null;
	try {
		config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
	} catch {
		// Keep the legacy default for ETL repositories without service target configuration.
	}
	const key = String(leagueId).toLowerCase();
	if (config) {
		const map = selected === 'staging' ? config.staging : config.targets;
		const target = map?.[key];
		if (typeof target === 'string' && target.trim()) return target.trim();
		if (selected === 'staging') {
			throw new Error(`No staging D1 target is registered for "${leagueId}"; refusing to fall back to production.`);
		}
		if (typeof config.fallback === 'string' && config.fallback.trim()) return config.fallback.trim();
	}
	return 'likelyhigh_db';
}

/**
 * @description Reads optional acquisition metadata from the league's cached schedule JSON.
 * @param {string} leagueId - ETL league or split-competition key.
 * @param {string|number} season - Schedule file season key.
 * @param {string} [root=process.cwd()] - ETL repository root.
 * @returns {{file: string, sourceTimestamp: string|null, providerVersion: string|null, request: string|null}|null} Source metadata when a recognized schedule cache exists.
 */
export function readScheduleSourceMetadata(leagueId, season, root = process.cwd()) {
	const league = String(leagueId).toLowerCase();
	const candidates = [
		path.resolve(root, 'data/raw', league, `schedule_${season}.json`),
	];
	if (league === 'nba') candidates.unshift(path.resolve(root, 'data/raw/nba', `schedule_${season}.json`));
	for (const filePath of [...new Set(candidates)]) {
		try {
			const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
			const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
			const fetched = Number(payload.fetched);
			const sourceTimestamp = typeof meta.time === 'string' ? meta.time
				: typeof meta.updatedAt === 'string' ? meta.updatedAt
					: typeof payload.retrieved_at === 'string' ? payload.retrieved_at
						: Number.isFinite(fetched) && fetched > 0 ? new Date(fetched < 1e12 ? fetched * 1000 : fetched).toISOString() : null;
			return {
				file: path.relative(root, filePath),
				sourceTimestamp,
				providerVersion: meta.version !== undefined && meta.version !== null ? String(meta.version)
					: payload.source ? String(payload.source) : payload.type ? String(payload.type) : null,
				request: typeof meta.request === 'string' ? meta.request : null,
			};
		} catch {
			// Other ETL providers may not have a JSON schedule cache with this naming convention.
		}
	}
	return null;
}
