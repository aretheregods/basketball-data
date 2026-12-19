import fs from 'fs/promises';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { dataPath } from '#utils';
import { runMigrations } from '../db/migrations-runner.mjs';
import { EUROPE_LEAGUE_REGISTRY, getLeagueDbPath, isEuropeanLeague, resolveLeagueForCompetition } from '../db/europe_league_registry.mjs';

const PLAYER_KEY_COLUMNS = Object.freeze(['game_id', 'team_id', 'player_id']);
const TEAM_KEY_COLUMNS = Object.freeze(['game_id', 'team_id']);

/**
 * @description Builds a stable key for one stat row, or null when its identity is incomplete.
 * @param {Record<string, any>} row - Stat row.
 * @param {readonly string[]} keyColumns - Primary-key columns for the table.
 * @returns {string|null} Key string or null.
 */
function statRowKey(row, keyColumns) {
	const values = keyColumns.map((column) => row[column]);
	if (values.some((value) => value === null || value === undefined || value === '')) return null;
	return values.map(String).join('\u0000');
}

/**
 * @description Normalizes a SQLite/JS value for content comparison.
 * @param {unknown} value - Raw value.
 * @returns {unknown} Normalized value.
 */
function normalizeSyncValue(value) {
	if (value === undefined || value === null) return null;
	if (typeof value === 'number' && !Number.isFinite(value)) return null;
	if (typeof value === 'boolean') return value ? 1 : 0;
	return value;
}

/**
 * @description Hashes a row's content over a fixed key set, excluding `synced`.
 * @param {Record<string, any>} row - Row to hash.
 * @param {Set<string>} keys - Columns included in the comparison.
 * @returns {string} Stable signature.
 */
function syncContentSignature(row, keys) {
	const ordered = [...keys].sort();
	return JSON.stringify(ordered.map((key) => [key, normalizeSyncValue(row[key])]));
}

/**
 * @description Reads the existing stat rows a load is about to rewrite.
 * @param {import('node:sqlite').DatabaseSync} db - Target SQLite database.
 * @param {string} table - Table name.
 * @param {string} league - League key stored in the `league` column.
 * @param {string} season - Season key stored in the `season` column.
 * @param {string[]|undefined} gameIds - Windowed game ids, or undefined for a whole season.
 * @returns {Record<string, any>[]} Existing rows.
 */
function readExistingStatRows(db, table, league, season, gameIds) {
	const hasTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
	if (!hasTable) return [];
	const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
	if (!columns.has('synced')) return [];
	if (Array.isArray(gameIds)) {
		const ids = [...new Set(gameIds.map(String))].filter(Boolean);
		if (ids.length === 0) return [];
		const rows = [];
		for (let start = 0; start < ids.length; start += 500) {
			const group = ids.slice(start, start + 500);
			const placeholders = group.map(() => '?').join(', ');
			rows.push(...db.prepare(`SELECT * FROM ${table} WHERE league = ? AND season = ? AND game_id IN (${placeholders})`)
				.all(league, season, ...group));
		}
		return rows;
	}
	return db.prepare(`SELECT * FROM ${table} WHERE league = ? AND season = ?`).all(league, season);
}

/**
 * @description Carries the stored `synced` flag over when a reloaded row is unchanged.
 *
 * `synced = 1` means "matches the last accepted publish"; a full or windowed reload that
 * rewrites identical content must not turn the whole season back into pending publish
 * work. New or changed rows become pending (`synced = 0`).
 * @param {import('node:sqlite').DatabaseSync} db - Target SQLite database.
 * @param {string} table - Stat table name.
 * @param {readonly string[]} keyColumns - Primary-key columns.
 * @param {Record<string, any>[]} rows - Rows about to be inserted.
 * @param {string} league - League key stored in the `league` column.
 * @param {string} season - Season key stored in the `season` column.
 * @param {string[]|undefined} gameIds - Windowed game ids, or undefined for a whole season.
 * @returns {void}
 */
function preserveSyncedState(db, table, keyColumns, rows, league, season, gameIds) {
	if (!rows.length) return;
	const existing = readExistingStatRows(db, table, league, season, gameIds);
	const byKey = new Map();
	for (const row of existing) {
		const key = statRowKey(row, keyColumns);
		if (key !== null) byKey.set(key, row);
	}
	for (const row of rows) {
		const key = statRowKey(row, keyColumns);
		const previous = key !== null ? byKey.get(key) : null;
		if (!previous) {
			row.synced = 0;
			continue;
		}
		const keys = new Set([...Object.keys(previous), ...Object.keys(row)].filter((name) => name !== 'synced'));
		const unchanged = syncContentSignature(previous, keys) === syncContentSignature(row, keys);
		row.synced = unchanged && previous.synced === 1 ? 1 : 0;
	}
}

/**
 * Reconciles a complete authoritative catalog snapshot by deleting games absent from it.
 * Dependent rows are removed first so no orphan box-score or play-by-play data remains.
 * @param {import('node:sqlite').DatabaseSync} db - Target league SQLite database.
 * @param {{competition_id:string, season_id:string, game_ids:string[]}} scope - Complete catalog scope.
 * @returns {number} Number of stale games removed.
 */
export function pruneMissingCatalogGames(db, scope) {
	if (!scope.competition_id || !scope.season_id || !Array.isArray(scope.game_ids)) {
		throw new Error('Authoritative catalog scope requires competition_id, season_id, and game_ids');
	}
	const retainedIds = new Set(scope.game_ids.map(String));
	const existing = db.prepare('SELECT id FROM games WHERE competition_id=? AND season_id=?').all(scope.competition_id, scope.season_id);
	const staleIds = existing.map(row => String(row.id)).filter(id => !retainedIds.has(id));
	if (staleIds.length === 0) return 0;
	const childTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
		.map(row => String(row.name))
		.filter(table => db.prepare(`PRAGMA table_info(\"${table.replaceAll('"', '""')}\")`).all().some(column => column.name === 'game_id'));
	for (const table of childTables) {
		if (table === 'games') continue;
		const quotedTable = `\"${table.replaceAll('"', '""')}\"`;
		const statement = db.prepare(`DELETE FROM ${quotedTable} WHERE game_id=?`);
		for (const id of staleIds) statement.run(id);
	}
	const deleteGame = db.prepare('DELETE FROM games WHERE id=? AND competition_id=? AND season_id=?');
	for (const id of staleIds) deleteGame.run(id, scope.competition_id, scope.season_id);
	return staleIds.length;
}

/**
 * @description Clears the stat rows a load is about to rewrite.
 *
 * A refresh with a window fetches a handful of games, so deleting the whole season would
 * throw away every other game's published state and its `synced` flag along with it. With
 * a window the delete is limited to the games in hand; without one it keeps the previous
 * season-wide reset, which is what a full backfill needs.
 * @param {import('node:sqlite').DatabaseSync} db - Target league SQLite database.
 * @param {{league: string, season: string, gameIds?: string[]}} scope - Season and, when
 *   the run is windowed, the games that were loaded. An empty list means the window caught
 *   nothing, so nothing is deleted.
 * @returns {void}
 */
export function clearSeasonStats(db, scope) {
	if (Array.isArray(scope.gameIds)) {
		// Windowed: an empty list means this run fetched no game, so the season stays put.
		const ids = [...new Set(scope.gameIds.map(String))].filter(Boolean);
		if (ids.length === 0) return;
		for (let start = 0; start < ids.length; start += 500) {
			const group = ids.slice(start, start + 500);
			const placeholders = group.map(() => '?').join(', ');
			db.prepare(`DELETE FROM player_game_stats WHERE league = ? AND season = ? AND game_id IN (${placeholders})`)
				.run(scope.league, scope.season, ...group);
			db.prepare(`DELETE FROM team_game_stats WHERE league = ? AND season = ? AND game_id IN (${placeholders})`)
				.run(scope.league, scope.season, ...group);
		}
		return;
	}
	db.prepare('DELETE FROM player_game_stats WHERE league = ? AND season = ?').run(scope.league, scope.season);
	db.prepare('DELETE FROM team_game_stats WHERE league = ? AND season = ?').run(scope.league, scope.season);
}

/**
 * @description Initializes the SQLite connection for a specific league and ensures schema tables exist.
 * Saves the SQLite file to `data/SQL/<LEAGUE>.sqlite` (e.g., `data/SQL/WNBA.sqlite`).
 * For European leagues, the database file is determined by the league registry
 * (e.g., `data/SQL/euroleague.sqlite`, `data/SQL/acb.sqlite`).
 *
 * @param {string} [league='wnba'] - The lowercase league identifier (e.g., 'wnba', 'euroleague', 'acb')
 * @param {string} [europeLeagueId=''] - Optional European league ID for schema migrations
 * @returns {Promise<import('node:sqlite').DatabaseSync>} - The initialized DatabaseSync instance
 */
export async function initDatabase(league = 'wnba', europeLeagueId = '', dbDirectory = dataPath('SQL')) {
	const dbDir = path.resolve(dbDirectory);
	await fs.mkdir(dbDir, { recursive: true });

	// Determine database file name
	let dbFileName;
	if (europeLeagueId && isEuropeanLeague(europeLeagueId)) {
		const config = EUROPE_LEAGUE_REGISTRY[europeLeagueId];
		dbFileName = config.dbFile.replace('.sqlite', '').toUpperCase();
	} else {
		dbFileName = league.toUpperCase();
	}

	const dbPath = path.join(dbDir, `${dbFileName}.sqlite`);

	const db = new DatabaseSync(dbPath);

	// Run pending database migrations, passing leagueId for conditional schema creation
	await runMigrations(db, europeLeagueId || league);

	// Add destroy method as compatibility wrapper for test cleanups and syncStage
	db.destroy = () => {
		db.close();
	};

	return db;
}

/**
 * @description Runs the load stage: takes transformed objects (or loads from cache)
 * and batch inserts them to a local SQLite staging database inside a single transaction.
 * For European leagues, data is distributed across individual league databases
 * (e.g., euroleague.sqlite, acb.sqlite, gbl.sqlite) based on competition_id.
 *
 * @param {string} league - The lowercase league identifier (e.g., 'wnba')
 * @param {string|number} year - The season year (e.g., '2023')
 * @param {{ players?: Record<string, any>[], teams?: Record<string, any>[] }} [cleanedGamesArray] - Optional array of cleaned objects
 * @param {Object} [options] - Additional options
 * @param {string} [options.boxscoreType='traditional'] - Scraper configuration type
 * @param {string} [options.competitions='euroleague'] - Comma-separated list of target competitions
 * @returns {Promise<void>}
 * @throws {Error} - If database initialization or loading fails
 */
export async function loadStage(league, year, cleanedGamesArray, options = {}) {
	const isPbp = options.boxscoreType === 'pbp' || options.type === 'pbp';
	const isWindowed = options.windowed === true || options.since !== undefined;
	console.log(`📥 Starting Stage 3 [LOAD] for ${league.toUpperCase()} - ${year}${isPbp ? ' (PBP)' : ''}`);

	let data = cleanedGamesArray;
	let hasDirectData = false;

	if (isPbp) {
		if (data && (Array.isArray(data.events) || Array.isArray(data.stints) || Array.isArray(data.archives))) {
			if ((data.events && data.events.length > 0) || (data.stints && data.stints.length > 0) || (data.archives && data.archives.length > 0)) {
				hasDirectData = true;
			}
		}
		if (!hasDirectData) {
			// Must mirror the cache key written by the transform stage (`2-transform.mjs`):
			// `pbp/<competitions or 'all'>/<year>/transformed.json` for every league, not only
			// for Europe. Without this, `--step=load` alone failed for all standalone leagues.
			const requestedComps = String(options.competitions || options.competition || 'all').toLowerCase();
			const cacheKey = requestedComps && requestedComps !== 'all' ? requestedComps.replaceAll(',', '_') : 'all';
			const cachePath = dataPath('transformed', league, 'pbp', cacheKey, String(year), 'transformed.json');
			try {
				console.log(`📂 No direct memory PBP data passed. Loading transformed PBP data from cache file: ${cachePath}`);
				const cacheContent = await fs.readFile(cachePath, 'utf8');
				data = JSON.parse(cacheContent);
			} catch (error) {
				console.error(`❌ Transformed PBP data cache file not found at ${cachePath}.`);
				throw new Error(`Failed to load PBP data for ${league.toUpperCase()} - ${year}. Raw data was not extracted or transformed yet. Please run Stage 1 [EXTRACT] first (e.g., node run.js --league=${league} --years=${year} --type=pbp --step=extract,transform,load).`);
			}
		}

		const events = (data && data.events) || [];
		const stints = (data && data.stints) || [];

		const archives = (data && data.archives) || [];
		if (events.length === 0 && stints.length === 0 && archives.length === 0) {
			const msg = `❌ No PBP event or stint records to load for ${league.toUpperCase()} - ${year}. Raw data was not extracted or transformed yet. Please run Stage 1 [EXTRACT] first (e.g., node run.js --league=${league} --years=${year} --type=pbp --step=extract,transform,load).`;
			console.error(msg);
			throw new Error(msg);
		}

		const isEurope = league.toLowerCase().startsWith('europe') || isEuropeanLeague(league.toLowerCase());
		const gamePrefixCompetition = (gameId) => ({ E: 'euroleague', U: 'eurocup', B: 'bcl', A: 'acb', L: 'lnb', I: 'lba', G: 'gbl', D: 'bbl', K: 'lkl', V: 'aba', N: 'bnxt', F: 'korisliiga' })[String(gameId || '').trim()[0]?.toUpperCase()] || '';
		const leagueBuckets = new Map();
		if (isEurope) {
			const bucketFor = (record) => {
				const competitionValue = String(record.competition_id || '').toLowerCase();
				const resolvedValue = resolveLeagueForCompetition(competitionValue);
				const competition = isEuropeanLeague(resolvedValue) ? competitionValue : gamePrefixCompetition(record.game_id);
				const leagueId = resolveLeagueForCompetition(competition);
				if (!isEuropeanLeague(leagueId)) throw new Error(`Cannot route European PBP record for competition "${competition}" and game "${record.game_id}".`);
				if (!leagueBuckets.has(leagueId)) leagueBuckets.set(leagueId, { events: [], stints: [], archives: [] });
				return leagueBuckets.get(leagueId);
			};
			for (const event of events) bucketFor(event).events.push(event);
			for (const stint of stints) bucketFor(stint).stints.push(stint);
			for (const archive of data.archives || []) bucketFor(archive).archives.push(archive);
		} else {
			leagueBuckets.set('', { events, stints, archives: data.archives || [] });
		}

		for (const [europeLeagueId, records] of leagueBuckets) {
			const databaseDirectory = options.databaseDirectory || dataPath('SQL');
			const dbPath = europeLeagueId
				? path.join(databaseDirectory, `${EUROPE_LEAGUE_REGISTRY[europeLeagueId].dbFile.replace('.sqlite', '').toUpperCase()}.sqlite`)
				: path.join(databaseDirectory, `${league.toUpperCase()}.sqlite`);
			console.log(`💾 Connecting to SQLite local staging database [${dbPath}]...`);
			const db = await initDatabase(league, europeLeagueId, databaseDirectory);
			try {
				db.exec('BEGIN TRANSACTION');
				// Replace the per-game source snapshot. Upserting new event IDs alone leaves
				// withdrawn or corrected provider actions in SQLite after a re-transform.
				const affectedGameIds = [...new Set([
					...records.archives.map((row) => String(row.game_id)),
					...records.events.map((row) => String(row.game_id)),
					...records.stints.map((row) => String(row.game_id)),
				])];
				if (affectedGameIds.length) {
					const placeholders = affectedGameIds.map(() => '?').join(', ');
					db.prepare(`DELETE FROM game_play_by_play WHERE game_id IN (${placeholders})`).run(...affectedGameIds);
					db.prepare(`DELETE FROM game_stints WHERE game_id IN (${placeholders})`).run(...affectedGameIds);
				}
				for (const [table, rows] of [['game_play_by_play', records.events], ['game_stints', records.stints]]) {
					if (rows.length === 0) continue;
					console.log(`📥 Inserting ${rows.length} ${table === 'game_stints' ? 'PBP stint' : 'PBP event'} rows into '${table}'...`);
					const keys = Object.keys(rows[0]);
					const placeholders = keys.map(() => '?').join(', ');
					const insertStmt = db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`);
					for (const row of rows) insertStmt.run(...keys.map(key => row[key] === undefined ? null : row[key]));
				}
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				console.error(`❌ Database PBP TRANSACTION failure:`, error);
				throw error;
			} finally {
				db.close();
			}
		}
		console.log(`✅ Stage 3 [LOAD] complete. Successfully routed PBP records to league databases.`);
		return;
	}

	if (data && (Array.isArray(data.players) || Array.isArray(data.teams))) {
		const playersCount = Array.isArray(data.players) ? data.players.length : 0;
		const teamsCount = Array.isArray(data.teams) ? data.teams.length : 0;
		const gamesCount = Array.isArray(data.games) ? data.games.length : 0;
		if (playersCount > 0 || teamsCount > 0 || gamesCount > 0) {
			hasDirectData = true;
		}
	}

	// Load from cache if empty or not provided
	if (!hasDirectData) {
		const cachePath = dataPath('transformed', league, String(year), 'transformed.json');
		try {
			console.log(`📂 No direct memory data passed. Loading transformed data from cache file: ${cachePath}`);
			const cacheContent = await fs.readFile(cachePath, 'utf8');
			data = JSON.parse(cacheContent);
		} catch (error) {
			console.error(`❌ Transformed data cache file not found at ${cachePath}.`);
			throw new Error(`Failed to load data for ${league.toUpperCase()} - ${year}. Raw data was not extracted or transformed yet. Please run Stage 1 [EXTRACT] first (e.g., node run.js --league=${league} --years=${year} --step=extract,transform,load).`);
		}
	}

	const players = (data && data.players) || [];
	const teams = (data && data.teams) || [];
	const catalogGames = Array.isArray(data?.games) ? data.games : [];

	// A windowed pass can legitimately find no new stat row: every game in its window was
	// already settled and published, or not started yet. That is not a failure, and the
	// catalog rows still describe the season, so the load keeps going. A run without a
	// window that finds no row is an empty season and still fails.
	const emptyWindow = isWindowed && players.length === 0 && teams.length === 0;

	if (players.length === 0 && teams.length === 0 && !(league.toLowerCase() === 'wnba' && catalogGames.length > 0) && !emptyWindow) {
		const msg = `❌ No player or team records to load for ${league.toUpperCase()} - ${year}.`;
		console.error(msg);
		throw new Error(msg);
	}
	if (emptyWindow) {
		console.log(`⏭️ No new stat rows in this window for ${league.toUpperCase()} - ${year}; the catalog rows are still written.`);
	}

	// ------------------------------------------------------------
	// EUROPE LEAGUE SPLIT LOGIC
	// ------------------------------------------------------------
	if (league.toLowerCase() === 'europe') {
		console.log(`🌍 Detected European league. Splitting data across per-league databases...`);

		// Collect all European data arrays from transformed output
		const europeData = {
			players: (data && data.players) || [],
			teams: (data && data.teams) || [],
			europe_competitions: (data && data.europe_competitions) || [],
			europe_teams: (data && data.europe_teams) || [],
			europe_team_aliases: (data && data.europe_team_aliases) || [],
			europe_players: (data && data.europe_players) || [],
			europe_games: (data && data.europe_games) || []
		};

		// Group data by competition_id, then map to league_id
		const dataByLeague = new Map();

		// Process each player - group by their league (competitionId)
		for (const player of europeData.players) {
			const compId = String(player.league || '').toLowerCase().trim();
			const leagueId = resolveLeagueForCompetition(compId);
			if (!leagueId) continue;
			if (!dataByLeague.has(leagueId)) {
				dataByLeague.set(leagueId, {
					players: [],
					teams: [],
					europe_competitions: [],
					europe_teams: [],
					europe_team_aliases: [],
					europe_players: [],
					europe_games: []
				});
			}
			dataByLeague.get(leagueId).players.push(player);
		}

		// Process each team - group by their league (league field)
		for (const team of europeData.teams) {
			const compId = String(team.league || '').toLowerCase().trim();
			const leagueId = resolveLeagueForCompetition(compId);
			if (!leagueId) continue;
			if (!dataByLeague.has(leagueId)) {
				dataByLeague.set(leagueId, {
					players: [],
					teams: [],
					europe_competitions: [],
					europe_teams: [],
					europe_team_aliases: [],
					europe_players: [],
					europe_games: []
				});
			}
			dataByLeague.get(leagueId).teams.push(team);
		}

		// Process europe_games - group by competition_id
		for (const game of europeData.europe_games) {
			const compId = String(game.competition_id || '').toLowerCase().trim();
			const leagueId = resolveLeagueForCompetition(compId);
			if (!leagueId) continue;

			if (!dataByLeague.has(leagueId)) {
				dataByLeague.set(leagueId, {
					players: [],
					teams: [],
					europe_competitions: [],
					europe_teams: [],
					europe_team_aliases: [],
					europe_players: [],
					europe_games: []
				});
			}
			const leagueBucket = dataByLeague.get(leagueId);
			leagueBucket.europe_games.push(game);
		}

		// Process europe_competitions - group by competition_id
		for (const comp of europeData.europe_competitions) {
			const compId = String(comp.id || '').toLowerCase().trim();
			const leagueId = resolveLeagueForCompetition(compId);
			if (!leagueId) continue;

			if (!dataByLeague.has(leagueId)) {
				dataByLeague.set(leagueId, {
					players: [],
					teams: [],
					europe_competitions: [],
					europe_teams: [],
					europe_team_aliases: [],
					europe_players: [],
					europe_games: []
				});
			}
			dataByLeague.get(leagueId).europe_competitions.push(comp);
		}

		// Process europe_teams - Ensure team is in EVERY league they play in
		for (const team of europeData.europe_teams) {
			const teamId = team.id;
			const leaguesForTeam = new Set();

			// 1. Primary league
			const primaryCompId = String(team.primary_domestic_league_id || '').toLowerCase().trim();
			const primaryLeagueId = resolveLeagueForCompetition(primaryCompId);
			if (primaryLeagueId) leaguesForTeam.add(primaryLeagueId);

			// 2. Leagues from games they participate in
			for (const game of europeData.europe_games) {
				if (game.home_team_id === teamId || game.away_team_id === teamId) {
					const gameCompId = String(game.competition_id || '').toLowerCase().trim();
					const gameLeagueId = resolveLeagueForCompetition(gameCompId);
					if (gameLeagueId) leaguesForTeam.add(gameLeagueId);
				}
			}

			// An unassociated reference entity must not leak into a default league DB.
			if (leaguesForTeam.size === 0) continue;

			for (const leagueId of leaguesForTeam) {
				if (!dataByLeague.has(leagueId)) {
					dataByLeague.set(leagueId, {
						players: [],
						teams: [],
						europe_competitions: [],
						europe_teams: [],
						europe_team_aliases: [],
						europe_players: [],
						europe_games: []
					});
				}
				const bucket = dataByLeague.get(leagueId);
				if (!bucket.europe_teams.find(t => t.id === teamId)) {
					bucket.europe_teams.push(team);
				}
			}
		}

		// Process europe_players - Ensure player is in EVERY league they play in
		for (const player of europeData.europe_players) {
			const playerId = player.id;
			const leaguesForPlayer = new Set();

			// 1. Assigned league
			const assignedCompId = String(player.league || '').toLowerCase().trim();
			const assignedLeagueId = resolveLeagueForCompetition(assignedCompId);
			if (assignedLeagueId) leaguesForPlayer.add(assignedLeagueId);

			// 2. Leagues from game stats they appear in
			for (const pstat of europeData.players) {
				if (pstat.player_id === playerId) {
					// We need the game's competition to find the league
					const game = europeData.europe_games.find(g => g.id === pstat.game_id);
					if (game) {
						const gameCompId = String(game.competition_id || '').toLowerCase().trim();
						const gameLeagueId = resolveLeagueForCompetition(gameCompId);
						if (gameLeagueId) leaguesForPlayer.add(gameLeagueId);
					}
				}
			}

			// An unassociated reference entity must not leak into a default league DB.
			if (leaguesForPlayer.size === 0) continue;

			for (const leagueId of leaguesForPlayer) {
				if (!dataByLeague.has(leagueId)) {
					dataByLeague.set(leagueId, {
						players: [],
						teams: [],
						europe_competitions: [],
						europe_teams: [],
						europe_team_aliases: [],
						europe_players: [],
						europe_games: []
					});
				}
				const bucket = dataByLeague.get(leagueId);
				if (!bucket.europe_players.find(p => p.id === playerId)) {
					bucket.europe_players.push(player);
				}
			}
		}

		// Process europe_team_aliases - group by team_id's leagues
		for (const alias of europeData.europe_team_aliases) {
			const teamId = alias.team_id;
			// Find all leagues this team belongs to
			const targetLeagues = [];
			for (const [leagueId, bucket] of dataByLeague) {
				if (bucket.europe_teams.find(t => t.id === teamId)) {
					targetLeagues.push(leagueId);
				}
			}

			for (const leagueId of targetLeagues) {
				dataByLeague.get(leagueId).europe_team_aliases.push(alias);
			}
		}

		// Load data into each league's individual database
		for (const [leagueId, leagueData] of dataByLeague) {
			console.log(`📊 Loading ${leagueId.toUpperCase()} Europe data into ${EUROPE_LEAGUE_REGISTRY[leagueId].dbFile}...`);

			const db = await initDatabase(leagueId, leagueId, options.databaseDirectory || dataPath('SQL'));

			try {
				db.exec('BEGIN TRANSACTION');

				// Normalize the 'league' column to the league ID (stat rows carry competition IDs).
				for (const player of leagueData.players) player.league = leagueId;
				for (const team of leagueData.teams) team.league = leagueId;

				// Clear the records this load rewrites: the whole season for a backfill, only the
				// loaded games for a windowed refresh. Unchanged rows keep their synced flag.
				const windowGameIds = isWindowed
					? [...leagueData.players, ...leagueData.teams].map((row) => String(row.game_id))
					: undefined;
				preserveSyncedState(db, 'player_game_stats', PLAYER_KEY_COLUMNS, leagueData.players, leagueId, String(year), windowGameIds);
				preserveSyncedState(db, 'team_game_stats', TEAM_KEY_COLUMNS, leagueData.teams, leagueId, String(year), windowGameIds);
				console.log(`🗑️ Clearing old database records for ${leagueId.toUpperCase()} - ${year}${windowGameIds ? ' (loaded games only)' : ''}...`);
				clearSeasonStats(db, { league: leagueId, season: String(year), gameIds: windowGameIds });

				// A full-season Europe load is the authoritative snapshot for the competitions
				// present in it. Remove stale catalog games that the transform no longer emits,
				// such as resolved-out playoff placeholders. Windowed refreshes keep other games.
				if (!windowGameIds && Array.isArray(leagueData.europe_games) && leagueData.europe_games.length > 0) {
					const idsByCompetition = new Map();
					for (const game of leagueData.europe_games) {
						const competitionId = String(game.competition_id || '').trim();
						if (!competitionId) continue;
						if (!idsByCompetition.has(competitionId)) idsByCompetition.set(competitionId, []);
						idsByCompetition.get(competitionId).push(String(game.id));
					}
					for (const [competitionId, gameIds] of idsByCompetition) {
						const placeholders = gameIds.map(() => '?').join(', ');
						const removed = Number(db.prepare(`DELETE FROM games WHERE season_id = ? AND competition_id = ? AND id NOT IN (${placeholders})`)
							.run(String(year), competitionId, ...gameIds).changes);
						if (removed > 0) console.log(`🧹 Reconciled ${removed} stale ${competitionId} game(s) from ${year}.`);
					}
				}

				// Batch insert players into player_game_stats
				if (leagueData.players && leagueData.players.length > 0) {
					console.log(`📥 Inserting ${leagueData.players.length} player rows into 'player_game_stats' for ${leagueId.toUpperCase()}...`);
					const keys = Object.keys(leagueData.players[0]);
					const placeholders = keys.map(() => '?').join(', ');
					const insertStmt = db.prepare(`INSERT OR REPLACE INTO player_game_stats (${keys.join(', ')}) VALUES (${placeholders})`);
					for (const player of leagueData.players) {
						const values = keys.map(k => player[k]);
						insertStmt.run(...values);
					}
				}

				// Batch insert teams into team_game_stats
				if (leagueData.teams && leagueData.teams.length > 0) {
					console.log(`📥 Inserting ${leagueData.teams.length} team rows into 'team_game_stats' for ${leagueId.toUpperCase()}...`);
					const keys = Object.keys(leagueData.teams[0]);
					const placeholders = keys.map(() => '?').join(', ');
					const insertStmt = db.prepare(`INSERT OR REPLACE INTO team_game_stats (${keys.join(', ')}) VALUES (${placeholders})`);
					for (const team of leagueData.teams) {
						const values = keys.map(k => team[k]);
						insertStmt.run(...values);
					}
				}

				// Supplemental European Referential Tables
				if (leagueData.europe_competitions && leagueData.europe_competitions.length > 0) {
					console.log(`📥 Inserting ${leagueData.europe_competitions.length} rows into 'competitions' for ${leagueId.toUpperCase()}...`);
					const insertStmt = db.prepare(`INSERT OR REPLACE INTO competitions (id, name, type) VALUES (?, ?, ?)`);
					for (const c of leagueData.europe_competitions) {
						insertStmt.run(c.id, c.name, c.type);
					}
				}

				if (leagueData.europe_teams && leagueData.europe_teams.length > 0) {
					console.log(`📥 Inserting ${leagueData.europe_teams.length} rows into 'teams' for ${leagueId.toUpperCase()}...`);
					const insertStmt = db.prepare(`INSERT OR REPLACE INTO teams (id, canonical_name, country_code, primary_domestic_league_id, abbreviation) VALUES (?, ?, ?, ?, ?)`);
					for (const t of leagueData.europe_teams) {
						insertStmt.run(t.id, t.canonical_name, t.country_code, t.primary_domestic_league_id, t.abbreviation ?? null);
					}
				}

				if (leagueData.europe_team_aliases && leagueData.europe_team_aliases.length > 0) {
					console.log(`📥 Inserting ${leagueData.europe_team_aliases.length} rows into 'team_aliases' for ${leagueId.toUpperCase()}...`);
					const insertStmt = db.prepare(`INSERT OR REPLACE INTO team_aliases (alias, team_id) VALUES (?, ?)`);
					for (const ta of leagueData.europe_team_aliases) {
						insertStmt.run(ta.alias, ta.team_id);
					}
				}

				if (leagueData.europe_players && leagueData.europe_players.length > 0) {
					console.log(`📥 Inserting ${leagueData.europe_players.length} rows into 'players' for ${leagueId.toUpperCase()}...`);
					const insertStmt = db.prepare(`INSERT OR REPLACE INTO players (id, canonical_name, normalized_name) VALUES (?, ?, ?)`);
					for (const p of leagueData.europe_players) {
						insertStmt.run(p.id, p.canonical_name, p.normalized_name);
					}
				}

				if (leagueData.europe_games && leagueData.europe_games.length > 0) {
					console.log(`📥 Inserting ${leagueData.europe_games.length} rows into 'games' for ${leagueId.toUpperCase()}...`);
					const insertStmt = db.prepare(`INSERT INTO games (id, competition_id, season_id, game_date, home_team_id, away_team_id, home_score, away_score, game_state, scheduled_start) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET competition_id=excluded.competition_id,season_id=excluded.season_id,game_date=excluded.game_date,home_team_id=excluded.home_team_id,away_team_id=excluded.away_team_id,home_score=COALESCE(excluded.home_score,games.home_score),away_score=COALESCE(excluded.away_score,games.away_score),game_state=CASE WHEN excluded.game_state='unknown' AND games.game_state IN ('final','live','postponed','cancelled') THEN games.game_state ELSE excluded.game_state END,scheduled_start=COALESCE(excluded.scheduled_start,games.scheduled_start)`);
					for (const g of leagueData.europe_games) {
						insertStmt.run(g.id, g.competition_id, g.season_id, g.game_date, g.home_team_id, g.away_team_id, g.home_score, g.away_score, g.game_state ?? 'unknown', g.scheduled_start ?? null);
					}
				}

				db.exec('COMMIT');
				console.log(`✅ Stage 3 [LOAD] complete for ${leagueId.toUpperCase()} Europe data.`);
			} catch (error) {
				db.exec('ROLLBACK');
				console.error(`❌ Database TRANSACTION failure for ${leagueId.toUpperCase()}:`, error);
				throw error;
			} finally {
				db.close();
			}
		}

		console.log(`✅ Stage 3 [LOAD] complete. European data distributed across per-league databases.\n`);
		return;
	}

	// ------------------------------------------------------------
	// ORIGINAL NON-EUROPE LEAGUE LOAD LOGIC (NBA, WNBA, etc.)
	// ------------------------------------------------------------
	const databaseDirectory = options.databaseDirectory ? path.resolve(options.databaseDirectory) : dataPath('SQL');
	const databasePath = path.join(databaseDirectory, `${league.toUpperCase()}.sqlite`);
	console.log(`💾 Connecting to SQLite local staging database [${databasePath}]...`);
	const normalizedLeague = league.toLowerCase();
	const catalogLeagueId = normalizedLeague.startsWith('nbl') ? 'nbl'
		: normalizedLeague.startsWith('bleague') ? 'bleague'
		: normalizedLeague.startsWith('cba') ? 'cba'
		: normalizedLeague;
	const standaloneCatalogLeague = ['wnba', 'bleague', 'cba', 'nbl'].includes(catalogLeagueId) ? catalogLeagueId : '';
	const db = await initDatabase(league, standaloneCatalogLeague, databaseDirectory);

	try {
		db.exec('BEGIN TRANSACTION');

		// A transform may declare its game list a complete snapshot of a competition/season. Anything
		// the snapshot omits is then stale: the B.League fetch feed echoes the previous season's rounds
		// one year ahead, so an upsert-only load keeps impossible future fixtures forever. A partial
		// capture never declares a scope, so an interrupted harvest cannot delete real games.
		if (Array.isArray(data.authoritative_catalog_scopes)) {
			for (const scope of data.authoritative_catalog_scopes) {
				if (scope.competition_id !== catalogLeagueId || String(scope.season_id) !== String(year)) continue;
				const removed = pruneMissingCatalogGames(db, {
					competition_id: scope.competition_id,
					season_id: String(scope.season_id),
					game_ids: (data.games || []).filter(game => game.competition_id === scope.competition_id && String(game.season_id) === String(scope.season_id)).map(game => game.id),
				});
				if (removed > 0) console.log(`🧹 Reconciled ${removed} stale catalog games from ${scope.competition_id}/${scope.season_id}.`);
			}
		}

		// Clear the records this load rewrites: the whole season for a backfill, only the loaded
		// games for a windowed refresh, whose other games must keep their rows and sync flags.
		// Reloaded rows whose content is unchanged keep synced=1 so a full reload does not
		// create a season-wide republish backlog.
		const windowGameIds = isWindowed
			? [...players, ...teams].map((row) => String(row.game_id))
			: undefined;
		preserveSyncedState(db, 'player_game_stats', PLAYER_KEY_COLUMNS, players, league, String(year), windowGameIds);
		preserveSyncedState(db, 'team_game_stats', TEAM_KEY_COLUMNS, teams, league, String(year), windowGameIds);
		console.log(`🗑️ Clearing old database records for ${league.toUpperCase()} - ${year}${windowGameIds ? ' (loaded games only)' : ''}...`);
		clearSeasonStats(db, { league, season: String(year), gameIds: windowGameIds });

		// Batch insert players in chunks of 100 to avoid SQLite limits
		if (players.length > 0) {
			console.log(`📥 Inserting ${players.length} player rows into 'player_game_stats'...`);
			const keys = Object.keys(players[0]);
			const placeholders = keys.map(() => '?').join(', ');
			const insertStmt = db.prepare(league.toLowerCase() === 'wnba'
				? `INSERT INTO player_game_stats (${keys.join(', ')}) VALUES (${placeholders}) ON CONFLICT(game_id,team_id,player_id) DO UPDATE SET ${keys.filter(key => !['game_id', 'team_id', 'player_id'].includes(key)).map(key => `${key}=excluded.${key}`).join(',')}`
				: `INSERT OR REPLACE INTO player_game_stats (${keys.join(', ')}) VALUES (${placeholders})`);
			for (const player of players) {
				const values = keys.map(k => player[k]);
				insertStmt.run(...values);
			}
		}

		// Batch insert teams in chunks of 100
		if (teams.length > 0) {
			console.log(`📥 Inserting ${teams.length} team rows into 'team_game_stats'...`);
			const keys = Object.keys(teams[0]);
			const placeholders = keys.map(() => '?').join(', ');
			const insertStmt = db.prepare(league.toLowerCase() === 'wnba'
				? `INSERT INTO team_game_stats (${keys.join(', ')}) VALUES (${placeholders}) ON CONFLICT(game_id,team_id) DO UPDATE SET ${keys.filter(key => !['game_id', 'team_id'].includes(key)).map(key => `${key}=excluded.${key}`).join(',')}`
				: `INSERT OR REPLACE INTO team_game_stats (${keys.join(', ')}) VALUES (${placeholders})`);
			for (const team of teams) {
				const values = keys.map(k => team[k]);
				insertStmt.run(...values);
			}
		}
		if ((['nba', 'wnba'].includes(league.toLowerCase()) || ['bleague', 'cba', 'nbl'].includes(catalogLeagueId)) && (Array.isArray(data.games) || ['bleague', 'cba', 'nbl'].includes(catalogLeagueId))) {
			const games = data.games;
			if (['bleague', 'cba', 'nbl'].includes(catalogLeagueId) || games.length > 0) {
				console.log(`📥 Inserting ${games.length} rows into 'games'...`);
				const competitionStmt = db.prepare(`INSERT OR REPLACE INTO competitions (id, name, type) VALUES (?, ?, ?)`);
				const competitionId = catalogLeagueId;
				const competitionName = { nba: 'National Basketball Association', wnba: "Women's National Basketball Association", bleague: 'B.LEAGUE', cba: 'Chinese Basketball Association', nbl: 'National Basketball League' }[competitionId];
				competitionStmt.run(competitionId, competitionName, 'league');
				const teamStmt = db.prepare(`INSERT OR REPLACE INTO teams (id, canonical_name, country_code, primary_domestic_league_id, abbreviation) VALUES (?, ?, ?, ?, ?)`);
				if (['bleague', 'cba', 'nbl'].includes(catalogLeagueId)) {
					for (const team of data.catalog_teams || []) teamStmt.run(team.id, team.canonical_name, team.country_code, team.primary_domestic_league_id, team.abbreviation ?? null);
					const aliasStmt = db.prepare(`INSERT OR REPLACE INTO team_aliases (alias, team_id) VALUES (?, ?)`);
					for (const alias of data.team_aliases || []) aliasStmt.run(alias.alias, alias.team_id);
					const playerStmt = db.prepare(`INSERT OR REPLACE INTO players (id, canonical_name, normalized_name) VALUES (?, ?, ?)`);
					for (const player of data.catalog_players || []) playerStmt.run(player.id, player.canonical_name, player.normalized_name);
					if (catalogLeagueId === 'cba') {
						const catalogCompetitionStmt = db.prepare(`INSERT OR REPLACE INTO competitions (id, name, type) VALUES (?, ?, ?)`);
						for (const competition of data.competitions || []) catalogCompetitionStmt.run(competition.id, competition.name, competition.type);
					}
				}
				const seenTeams = new Set();
				for (const team of (['bleague', 'cba', 'nbl'].includes(catalogLeagueId) ? [] : teams)) {
					const id = String(team.team_id);
					if (seenTeams.has(id)) continue;
					seenTeams.add(id);
						teamStmt.run(id, team.team_name, 'US', competitionId, team.team_abbreviation ?? null);
				}
				for (const team of data.catalog_teams || []) teamStmt.run(team.id, team.canonical_name, team.country_code || 'US', team.primary_domestic_league_id || competitionId, team.abbreviation ?? null);
				if (Array.isArray(games)) {
					const gameStmt = db.prepare(`INSERT INTO games (id, competition_id, season_id, game_date, home_team_id, away_team_id, home_score, away_score, event_type, event_name, is_special_event, game_state, scheduled_start) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET competition_id=excluded.competition_id,season_id=excluded.season_id,game_date=excluded.game_date,home_team_id=excluded.home_team_id,away_team_id=excluded.away_team_id,event_type=excluded.event_type,event_name=excluded.event_name,is_special_event=excluded.is_special_event,home_score=COALESCE(excluded.home_score,games.home_score),away_score=COALESCE(excluded.away_score,games.away_score),game_state=CASE WHEN excluded.game_state IN ('final','forfeit') THEN excluded.game_state ELSE games.game_state END,scheduled_start=COALESCE(excluded.scheduled_start,games.scheduled_start) WHERE games.competition_id IS NOT excluded.competition_id OR games.season_id IS NOT excluded.season_id OR games.game_date IS NOT excluded.game_date OR games.home_team_id IS NOT excluded.home_team_id OR games.away_team_id IS NOT excluded.away_team_id OR games.event_type IS NOT excluded.event_type OR games.event_name IS NOT excluded.event_name OR games.is_special_event IS NOT excluded.is_special_event OR (excluded.home_score IS NOT NULL AND games.home_score IS NOT excluded.home_score) OR (excluded.away_score IS NOT NULL AND games.away_score IS NOT excluded.away_score) OR (excluded.game_state IS NOT games.game_state) OR (excluded.scheduled_start IS NOT NULL AND games.scheduled_start IS NOT excluded.scheduled_start)`);
					for (const game of games) gameStmt.run(game.id, game.competition_id, game.season_id, game.game_date, game.home_team_id, game.away_team_id, game.home_score, game.away_score, game.event_type || 'league_game', game.event_name ?? null, game.is_special_event ? 1 : 0, game.game_state || 'scheduled', game.scheduled_start ?? null);
				}
			}
		}

		// Supplemental European Referential Tables (only applies if data includes them)
		if (data && data.europe_competitions && data.europe_competitions.length > 0) {
			console.log(`📥 Inserting ${data.europe_competitions.length} rows into 'competitions'...`);
			const insertStmt = db.prepare(`INSERT OR REPLACE INTO competitions (id, name, type) VALUES (?, ?, ?)`);
			for (const c of data.europe_competitions) {
				insertStmt.run(c.id, c.name, c.type);
			}
		}

		if (data && data.europe_teams && data.europe_teams.length > 0) {
			console.log(`📥 Inserting ${data.europe_teams.length} rows into 'teams'...`);
			const insertStmt = db.prepare(`INSERT OR REPLACE INTO teams (id, canonical_name, country_code, primary_domestic_league_id) VALUES (?, ?, ?, ?)`);
			for (const t of data.europe_teams) {
				insertStmt.run(t.id, t.canonical_name, t.country_code, t.primary_domestic_league_id);
			}
		}

		if (data && data.europe_team_aliases && data.europe_team_aliases.length > 0) {
			console.log(`📥 Inserting ${data.europe_team_aliases.length} rows into 'team_aliases'...`);
			const insertStmt = db.prepare(`INSERT OR REPLACE INTO team_aliases (alias, team_id) VALUES (?, ?)`);
			for (const ta of data.europe_team_aliases) {
				insertStmt.run(ta.alias, ta.team_id);
			}
		}

		if (data && data.europe_players && data.europe_players.length > 0) {
			console.log(`📥 Inserting ${data.europe_players.length} rows into 'players'...`);
			const insertStmt = db.prepare(`INSERT OR REPLACE INTO players (id, canonical_name, normalized_name) VALUES (?, ?, ?)`);
			for (const p of data.europe_players) {
				insertStmt.run(p.id, p.canonical_name, p.normalized_name);
			}
		}

		if (data && data.europe_games && data.europe_games.length > 0) {
			console.log(`📥 Inserting ${data.europe_games.length} rows into 'games'...`);
			const insertStmt = db.prepare(`INSERT OR REPLACE INTO games (id, competition_id, season_id, game_date, home_team_id, away_team_id, home_score, away_score, game_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
			for (const g of data.europe_games) {
				insertStmt.run(g.id, g.competition_id, g.season_id, g.game_date, g.home_team_id, g.away_team_id, g.home_score, g.away_score, g.game_state ?? 'unknown');
			}
		}

		db.exec('COMMIT');
		console.log(`✅ Stage 3 [LOAD] complete. Successfully saved records to local staging database.`);
	} catch (error) {
		db.exec('ROLLBACK');
		console.error(`❌ Database TRANSACTION failure:`, error);
		throw error;
	} finally {
		db.close();
	}
}
