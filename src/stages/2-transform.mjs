import fs from 'fs/promises';
import fsSync from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import { BaseNormalizer, resolveTeamGameMinutes, formatTeamMinutes, dataPath } from '#utils';

/**
 * @description Regulation team-minute total for a 40-minute NBL game. The provider payload
 * carries no team-level duration, so the roster is the only record of extra periods.
 * @type {number}
 */
const NBL_REGULATION_TEAM_MINUTES = 200;
import { transformEurope } from '../scrapers/europe/europe_transform.mjs';
import { transformBLeague } from '../scrapers/bleague/bleague_transform.mjs';
import { transformCBA } from '../scrapers/cba/cba_transform.mjs';
import { getEuropeGamePrefix } from '../scrapers/europe/europe.mjs';
import { EUROPE_LEAGUE_REGISTRY, resolveLeagueForCompetition } from '../db/europe_league_registry.mjs';
import { createBnxtAliasResolver, resolveBnxtPbpIdentities } from '../scrapers/europe/pbp/BnxtPbpIdentityResolver.mjs';
import { readCbaSupplement } from '../scrapers/cba/providers/CbaSupplementProvider.mjs';
import { buildCbaPlayerCrosswalk } from '../scrapers/cba/providers/CbaPlayerCrosswalk.mjs';
import { filterWindowFiles, resolveWindowIds } from '../utils/refreshWindow.mjs';

/**
 * @description Map helper to convert a Stats API result set (headers + rowSet) to objects.
 * @param {Object} resultSet - The result set object with headers and rowSet
 * @returns {Record<string, any>[]} - Array of mapped objects
 */
function mapResultSet(resultSet) {
	if (!resultSet || !Array.isArray(resultSet.headers) || !Array.isArray(resultSet.rowSet)) {
		return [];
	}
	const headers = resultSet.headers;
	return resultSet.rowSet.map(row => {
		/** @type {Record<string, any>} */
		const obj = {};
		row.forEach((value, index) => {
			obj[headers[index]] = value;
		});
		return obj;
	});
}

/** @param {number|null} made @param {number|null} attempts @returns {number|null} */
function nullableRate(made, attempts) {
	return BaseNormalizer.calculateNullableRate(made, attempts);
}

/**
 * @description Reads the provider's GameRotation intervals and seeds each period's
 * starting five. A quarter break hides substitutions: the last five of the previous
 * period is not the first five of the next one, and the play-by-play carries no
 * transition between them. Carrying the stale five forward mis-attributes the whole
 * period, so only the rotation's on-court intervals can anchor it.
 * @param {string} gameId - Canonical game id.
 * @param {Record<string, {id: string, name: string}[]>} rosterByTeam - Roster by side.
 * @param {string} homeTeamId - Canonical home team id.
 * @param {string} awayTeamId - Canonical away team id.
 * @param {number} year - Season start year, e.g. 2026.
 * @returns {Promise<{lineupsByPeriod: Record<string, {home: string[], away: string[]}>, intervals: {id: string, teamId: string, in: number, out: number}[]}>}
 *   The seeded five per period and the provider intervals used to derive them.
 */
async function loadNbaPeriodLineups(gameId, rosterByTeam, homeTeamId, awayTeamId, year) {
	const seasonYear = Number(year);
	const seasonLabel = `${seasonYear}-${String(seasonYear + 1).slice(-2)}`;
	const directory = path.resolve('data/raw/nba/gamerotation', seasonLabel, String(gameId));
	let files;
	try {
		files = (await fs.readdir(directory)).filter((file) => file.endsWith('.json')).sort();
	} catch {
		return { lineupsByPeriod: {}, intervals: [] };
	}
	const file = files.at(-1);
	if (!file) return { lineupsByPeriod: {}, intervals: [] };
	let payload;
	try {
		payload = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
	} catch {
		return { lineupsByPeriod: {}, intervals: [] };
	}
	const intervals = [];
	for (const set of payload?.resultSets || []) {
		if (!Array.isArray(set?.headers) || !Array.isArray(set?.rowSet)) continue;
		const index = Object.fromEntries(set.headers.map((header, position) => [header, position]));
		for (const row of set.rowSet) {
			intervals.push({
				id: String(row[index.PERSON_ID]),
				teamId: String(row[index.TEAM_ID]),
				in: Number(row[index.IN_TIME_REAL]),
				out: Number(row[index.OUT_TIME_REAL]),
			});
		}
	}
	if (!intervals.length) return { lineupsByPeriod: {}, intervals: [] };
	const rosterIds = (teamId) => new Set((rosterByTeam[teamId] || []).map((player) => String(player.id)));
	const homeRoster = rosterIds(homeTeamId);
	const awayRoster = rosterIds(awayTeamId);
	const five = (candidates, roster) =>
		candidates.length === 5 && new Set(candidates).size === 5
			&& (roster.size === 0 || candidates.every((id) => roster.has(id)));
	const periodOf = (out) => out <= 28800
		? Math.ceil(out / 7200)
		: 4 + Math.ceil((out - 28800) / 3000);
	const lastPeriod = Math.max(4, ...intervals.map((row) => periodOf(row.out)));
	const lineupsByPeriod = {};
	let elapsedBeforePeriod = 0;
	for (let period = 1; period <= Math.max(lastPeriod, 4); period += 1) {
		const point = elapsedBeforePeriod * 10 + 5;
		const home = intervals
			.filter((row) => row.teamId === homeTeamId && row.in <= point && row.out > point)
			.map((row) => row.id);
		const away = intervals
			.filter((row) => row.teamId === awayTeamId && row.in <= point && row.out > point)
			.map((row) => row.id);
		if (five(home, homeRoster) && five(away, awayRoster)) {
			lineupsByPeriod[String(period)] = { home, away };
		}
		elapsedBeforePeriod += period <= 4 ? 720 : 300;
	}
	return { lineupsByPeriod, intervals };
}

/** @param {unknown} value @returns {string|null} */
function normalizeNullableMinutes(value) {
	if (value === null || value === undefined || String(value).trim() === '') return null;
	return String(BaseNormalizer.parseMinutesToFloat(value));
}

/** @param {Record<string, any>[]} players @param {string} field @param {string} [fallbackField] @returns {number|null} */
function sumNullablePlayerStat(players, field, fallbackField) {
	if (players.length === 0) return null;
	const values = players.map((player) => {
		const stats = player.statistics || {};
		return BaseNormalizer.toNullableNumber(stats[field]) ??
			(fallbackField ? BaseNormalizer.toNullableNumber(stats[fallbackField]) : null);
	});
	return BaseNormalizer.sumNullableNumbers(values);
}

/** Compare the transformer's final chronological event with the catalog score. */
export function terminalScoreMatchesCatalog(events, catalogGame) {
	const terminal = events.at(-1);
	return Boolean(terminal)
		&& Number(terminal.home_score) === Number(catalogGame.home_score)
		&& Number(terminal.away_score) === Number(catalogGame.away_score);
}

function addPbpTeamAlias(aliasMap, sourceId, canonicalId) {
	if (sourceId === null || sourceId === undefined || canonicalId === null || canonicalId === undefined) return;
	const alias = String(sourceId).trim();
	const canonical = String(canonicalId).trim();
	if (!alias || !canonical) return;
	aliasMap.set(alias, canonical);
	aliasMap.set(alias.toUpperCase(), canonical);
}

function sourcePbpTeamAliases(league, rawData, canonicalTeams) {
	const aliases = new Map();
	const root = rawData?.data && typeof rawData.data === 'object' ? rawData.data : rawData;
	const addTeam = (team, canonicalId) => {
		if (!team || typeof team !== 'object') return;
		for (const key of ['id', 'external_id', 'externalId', 'teamId', 'team_id', 'team_code', 'teamCode', 'code', 'name', 'teamName']) {
			addPbpTeamAlias(aliases, team[key], canonicalId);
		}
	};
	addTeam(root?.home_team || root?.homeTeam, canonicalTeams?.homeTeamId);
	addTeam(root?.away_team || root?.awayTeam, canonicalTeams?.awayTeamId);
	addPbpTeamAlias(aliases, root?.homeTeamId, canonicalTeams?.homeTeamId);
	addPbpTeamAlias(aliases, root?.awayTeamId, canonicalTeams?.awayTeamId);
	if (rawData?.source === 'sportradar_widget_pbp') {
		const providerData = rawData.providerResponse?.data;
		const fixture = providerData?.banner?.fixture || providerData?.fixture;
		for (const competitor of Array.isArray(fixture?.competitors) ? fixture.competitors : []) {
			const canonicalId = competitor.isHome === true ? canonicalTeams?.homeTeamId
				: competitor.isHome === false ? canonicalTeams?.awayTeamId : null;
			addPbpTeamAlias(aliases, competitor.entityId, canonicalId);
		}
	}
	if (String(league).toLowerCase().startsWith('nbl')) {
		const pbp = Array.isArray(root?.play_by_play) ? root.play_by_play : [];
		for (const event of pbp) {
			const side = event?.team_id === root?.home_team?.id || event?.team_id === root?.home_team?.external_id ? 'home'
				: event?.team_id === root?.away_team?.id || event?.team_id === root?.away_team?.external_id ? 'away' : null;
			if (side) addPbpTeamAlias(aliases, event.team_id, side === 'home' ? canonicalTeams?.homeTeamId : canonicalTeams?.awayTeamId);
		}
	}
	if (String(league).toLowerCase().startsWith('europe')) {
		const pbp = rawData?.pbp && typeof rawData.pbp === 'object' ? rawData.pbp : rawData;
		for (const key of ['TeamA', 'CodeTeamA', 'teamA', 'codeTeamA']) addPbpTeamAlias(aliases, pbp?.[key], canonicalTeams?.homeTeamId);
		for (const key of ['TeamB', 'CodeTeamB', 'teamB', 'codeTeamB']) addPbpTeamAlias(aliases, pbp?.[key], canonicalTeams?.awayTeamId);
	}
	return aliases;
}

/** Normalize provider-specific PBP team identifiers to the schedule's canonical IDs. */
export function normalizePbpTeamIdentities(league, rawData, canonicalTeams, events) {
	if (!canonicalTeams || !Array.isArray(events)) return { unmappedCount: 0 };
	const participantIds = new Set([String(canonicalTeams.homeTeamId), String(canonicalTeams.awayTeamId)]);
	const aliases = sourcePbpTeamAliases(league, rawData, canonicalTeams);
	let unmappedCount = 0;
	for (const event of events) {
		if (event.team_id === null || event.team_id === undefined || event.team_id === '') continue;
		const sourceId = String(event.team_id).trim();
		// Providers commonly encode period/clock events with teamId 0. That is a
		// deliberate no-team marker, not an unresolved participant identity.
		if (sourceId === '0') {
			event.team_id = null;
			continue;
		}
		const mappedId = aliases.get(sourceId) || aliases.get(sourceId.toUpperCase());
		if (mappedId) event.team_id = mappedId;
		else if (!participantIds.has(sourceId)) {
			if (String(league).toLowerCase().startsWith('nba')) event.team_id = null;
			else unmappedCount++;
		}
	}
	return { unmappedCount };
}

/** Classifies what the normalized PBP archive can honestly provide for one source payload. */
export function classifyPbpArchive(gameId, rawData, eventCount, updatedAt = new Date().toISOString(), competitionId = null) {
	const completeness = rawData?.source === 'period_scores' ? 'summary_only' : eventCount > 0 ? 'detailed' : 'unavailable';
	return {
		game_id: String(gameId),
		...(competitionId ? { competition_id: String(competitionId) } : {}),
		source: rawData?.source || 'basketball-data normalized archive',
		transform_version: 'stage2-v1',
		completeness,
		event_count: eventCount,
		event_sha256: null,
		updated_at: updatedAt,
	};
}

/**
 * @description Runs the transformation stage: loops through local raw JSON files,
 * cleans strings, calculates advanced basketball metrics (TS%, eFG%, Game Score),
 * and structures the data into flat database-ready records.
 * Saves the transformed data as cached JSON and returns the collections.
 *
 * @param {string} league - The lowercase league identifier (e.g., 'wnba')
 * @param {string|number} year - The season year (e.g., '2023')
 * @param {{boxscoreType?: string, type?: string, competitions?: string, competition?: string, outputDirectory?: string, schedule?: Record<string, any>}} [options] - Transform mode, competition filters, schedule source, and optional isolated output root.
 * @returns {Promise<{ players: Record<string, any>[], teams: Record<string, any>[] }>} - The transformed collections
 * @throws {Error} - If reading files or transformation fails
 */
export async function transformStage(league, year, options = {}) {
	const isPbp = options.boxscoreType === 'pbp' || options.type === 'pbp';
	const requestedComps = (options.competitions || options.competition || 'all').toLowerCase();
	const outputDirectory = options.outputDirectory || dataPath('transformed');
	console.log(`⚙️ Starting Stage 2 [TRANSFORM] for ${league.toUpperCase()} - ${year}${isPbp ? ' (PBP)' : ''}`);

	let rawDir = dataPath('raw', league, String(year));
	// A `--since` run reads only the games the extract pass fetched. The manifest beside the
	// raw captures keeps a separate `--step=transform` run inside the same window.
	const windowIds = await resolveWindowIds({ since: options.since, windowIds: options.windowIds, rawDirectory: rawDir });
	if (windowIds) console.log(`🪟 Window: reading ${windowIds.size} fetched game(s) only.`);

	if (isPbp) {
		const jsonFilesMap = [];
		if (league.toLowerCase().startsWith('europe')) {
			let subFolders = [...new Set(Object.values(EUROPE_LEAGUE_REGISTRY).flatMap(config => config.competitions))]
				.map(comp => ({ adriatic: 'aba', winner_league: 'israel', isl: 'israel', fec: 'fiba_europe_cup', feba: 'fiba_europe_cup' }[comp] || comp));
			subFolders = [...new Set(subFolders)];

			if (requestedComps && requestedComps !== 'all') {
				const compList = requestedComps.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
				if (compList.length > 0) {
					const selectedFolders = compList.map(comp => {
						const leagueId = resolveLeagueForCompetition(comp);
						const config = EUROPE_LEAGUE_REGISTRY[leagueId];
						return config ? config.competitions.map(id => ({ adriatic: 'aba', winner_league: 'israel', isl: 'israel', fec: 'fiba_europe_cup', feba: 'fiba_europe_cup' }[id] || id)) : [comp];
					}).flat();
					subFolders = subFolders.filter(sf => selectedFolders.includes(sf));
				}
			}

			const expectedPbpPrefix = {
				euroleague: 'E', eurocup: 'U', bcl: 'B', acb: 'A', lnb: 'L', lba: 'I',
				gbl: 'G', bbl: 'D', lkl: 'K', aba: 'V', bnxt: 'N', korisliiga: 'F',
			};
			let misplacedFiles = 0;
			for (const sf of subFolders) {
				const sfDir = path.resolve('data/raw', league.includes('_test') ? league : 'europe', 'pbp', sf, String(year));
				try {
					const sfFiles = await fs.readdir(sfDir);
					for (const f of filterWindowFiles(sfFiles, windowIds)) {
						const expectedPrefix = expectedPbpPrefix[sf];
						if (expectedPrefix && getEuropeGamePrefix(f) !== expectedPrefix) {
							misplacedFiles++;
							continue;
						}
						jsonFilesMap.push({ dir: sfDir, fileName: f });
					}
				} catch (e) {
					// Subfolder doesn't exist
				}
			}
			if (misplacedFiles > 0) {
				console.warn(`⚠️ Ignored ${misplacedFiles} play-by-play files whose competition prefix does not match their archive folder.`);
			}
		} else {
			const dir = path.resolve('data/raw', league, 'pbp', String(year));
			try {
				const files = await fs.readdir(dir);
				for (const f of filterWindowFiles(files, windowIds)) {
					jsonFilesMap.push({ dir, fileName: f });
				}
			} catch (e) {
				// Directory doesn't exist
			}
		}

		if (jsonFilesMap.length === 0) {
			console.warn(`⚠️ Raw PBP data directory does not exist or contains no JSON files.`);
			console.warn(`💡 Hint: Ensure you have executed Stage 1 [EXTRACT] first (e.g., node run.js --league=${league} --years=${year} --type=pbp --step=extract,transform,load)`);
			return { events: [], stints: [] };
		} else {
			console.log(`📂 Found ${jsonFilesMap.length} raw PBP JSON files to transform.`);
		}
		const widgetGameIds = new Set(jsonFilesMap
			.filter(({ fileName }) => fileName.endsWith('.sportradar_widget.json'))
			.map(({ fileName }) => fileName.slice(0, -'.sportradar_widget.json'.length)));

		const allEvents = [];
		const allStints = [];
		const allArchives = [];
		const canonicalTeamsByGame = new Map();
		const catalogGamesById = new Map();
		const playersByGame = new Map();
		const nbaStartingLineupsByGame = new Map();
		const wnbaStartingLineupsByGame = new Map();
		let canonicalCatalogAvailable = false;
		try {
			const catalogPath = dataPath('transformed', league.toLowerCase(), String(year), 'transformed.json');
			const catalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
			canonicalCatalogAvailable = true;
			for (const player of catalog.players || []) {
				const gameKey = String(player.game_id);
				playersByGame.set(gameKey, [...(playersByGame.get(gameKey) || []), player]);
			}
			for (const game of (catalog.games?.length ? catalog.games : catalog.europe_games || [])) {
				catalogGamesById.set(String(game.id), game);
				canonicalTeamsByGame.set(String(game.id), {
					homeTeamId: game.home_team_id, awayTeamId: game.away_team_id,
				});
			}
		} catch {
			console.warn(`⚠️ Canonical ${league.toUpperCase()} schedule catalog unavailable; PBP team IDs will retain provider identifiers.`);
		}
		if (league.toLowerCase() === 'europe') {
			// European schedules are stored in one SQLite file per competition; the shared
			// transformed catalog can represent only the last league transformed. Read each
			// league's authoritative schedule directly so PBP validation has complete coverage.
			for (const [leagueId, config] of Object.entries(EUROPE_LEAGUE_REGISTRY)) {
				const databasePath = dataPath('SQL', `${config.dbFile.replace(/\.sqlite$/i, '').toUpperCase()}.sqlite`);
				if (!fsSync.existsSync(databasePath)) continue;
				let database;
				try {
					database = new DatabaseSync(databasePath, { readOnly: true });
					const games = database.prepare('SELECT id, competition_id, home_team_id, away_team_id, home_score, away_score, game_state FROM games WHERE season_id = ?').all(String(year));
					canonicalCatalogAvailable = true;
					for (const game of games) {
						const catalogGame = { ...game, competition_id: game.competition_id || leagueId };
						catalogGamesById.set(String(game.id), catalogGame);
						canonicalTeamsByGame.set(String(game.id), { homeTeamId: game.home_team_id, awayTeamId: game.away_team_id });
					}
					// The roster is the naming authority for a roster identifier, so each
					// league's own box roster is loaded for the crosswalk. The shared
					// transformed catalog carries only the last European league transformed,
					// so it cannot name every game's roster. ``team_id`` is part of the row:
					// the crosswalk builds one index per side, and a roster without it
					// resolves no alias at all, which clears every lineup the state
					// machine had built.
					const rosterRows = database.prepare('SELECT game_id, player_id, player_name, team_id FROM player_game_stats').all();
					for (const row of rosterRows) {
						const key = String(row.game_id);
						const existing = playersByGame.get(key) || [];
						const entry = { player_id: row.player_id, player_name: row.player_name, team_id: row.team_id };
						const position = existing.findIndex((player) => String(player.player_id) === String(row.player_id));
						// The shared transformed catalog can already name this player
						// without a side; the league database is the authority, so the row
						// is merged rather than dropped.
						playersByGame.set(key, position >= 0
							? existing.map((player, index) => (index === position ? { ...player, ...entry } : player))
							: [...existing, entry]);
					}
				} catch (error) {
					console.warn(`⚠️ Could not read canonical schedule from ${databasePath}: ${error.message}`);
				} finally {
					database?.close();
				}
			}
		}
		if (league.toLowerCase().startsWith('nba')) {
			const databasePath = dataPath('SQL', 'NBA.sqlite');
			if (fsSync.existsSync(databasePath)) {
				let database;
				try {
					database = new DatabaseSync(databasePath, { readOnly: true });
					const games = database.prepare(`
						SELECT g.id, g.home_team_id, g.away_team_id
						FROM games g
						JOIN team_game_stats h ON h.game_id = g.id AND h.team_id = g.home_team_id
						JOIN team_game_stats a ON a.game_id = g.id AND a.team_id = g.away_team_id
						WHERE g.home_score IS NOT NULL AND g.away_score IS NOT NULL
							AND h.pts = g.home_score AND a.pts = g.away_score
							AND CAST(h.min AS REAL) >= 240 AND CAST(a.min AS REAL) >= 240
					`).all();
					const rosterRows = database.prepare('SELECT game_id, team_id, player_id, player_name, start_position FROM player_game_stats').all();
					const sidesByGame = new Map(games.map((game) => [String(game.id), { home: String(game.home_team_id), away: String(game.away_team_id) }]));
					const playersByGameTeam = new Map();
					for (const player of rosterRows) {
						const key = `${player.game_id}:${player.team_id}`;
						if (!playersByGameTeam.has(key)) playersByGameTeam.set(key, []);
						playersByGameTeam.get(key).push({
							id: String(player.player_id), name: String(player.player_name || ''),
							isStarter: Boolean(String(player.start_position || '').trim()),
						});
					}
					for (const [gameId, sides] of sidesByGame) {
						const homeRoster = playersByGameTeam.get(`${gameId}:${sides.home}`) || [];
						const awayRoster = playersByGameTeam.get(`${gameId}:${sides.away}`) || [];
						const home = [...new Set(homeRoster.filter((player) => player.isStarter).map((player) => player.id))];
						const away = [...new Set(awayRoster.filter((player) => player.isStarter).map((player) => player.id))];
						if (home.length === 5 && away.length === 5) {
							nbaStartingLineupsByGame.set(gameId, {
								home, away, homeTeamId: sides.home, awayTeamId: sides.away,
								rosterByTeam: {
									[sides.home]: homeRoster.map(({ id, name }) => ({ id, name })),
									[sides.away]: awayRoster.map(({ id, name }) => ({ id, name })),
								},
							});
						}
					}
					let rotationSeededGames = 0;
					let rotationSeededPeriods = 0;
					for (const [gameId, context] of nbaStartingLineupsByGame) {
						const rotation = await loadNbaPeriodLineups(
							gameId, context.rosterByTeam, context.homeTeamId, context.awayTeamId, year,
						);
						const periods = Object.keys(rotation.lineupsByPeriod);
						if (periods.length === 0) continue;
						context.lineupsByPeriod = rotation.lineupsByPeriod;
						context.rotationIntervals = rotation.intervals;
						rotationSeededGames += 1;
						rotationSeededPeriods += periods.length;
					}
					console.log(`🏀 Loaded ${nbaStartingLineupsByGame.size} completed-game NBA starter lineups for PBP reconstruction.`);
					console.log(`🧭 Seeded period-start lineups from GameRotation for ${rotationSeededGames} games (${rotationSeededPeriods} periods).`);
				} catch (error) {
					console.warn(`⚠️ Could not read completed-game NBA starters: ${error.message}`);
				} finally {
					database?.close();
				}
			}
		}
		if (league.toLowerCase().startsWith('wnba')) {
			for (const [gameId, game] of catalogGamesById) {
				const players = playersByGame.get(gameId) || [];
				const homeTeamId = String(game.home_team_id ?? '');
				const awayTeamId = String(game.away_team_id ?? '');
				const homePlayers = players.filter((player) => String(player.team_id) === homeTeamId);
				const awayPlayers = players.filter((player) => String(player.team_id) === awayTeamId);
				const starters = (teamPlayers) => teamPlayers.filter((player) => String(player.start_position || '').trim());
				const homeStarters = starters(homePlayers).map((player) => String(player.player_id));
				const awayStarters = starters(awayPlayers).map((player) => String(player.player_id));
				if (homeStarters.length !== 5 || awayStarters.length !== 5
					|| new Set(homeStarters).size !== 5 || new Set(awayStarters).size !== 5) continue;
				// The box minutes are the measured target the 2025 period-start fives
				// are solved against. A missing minute is a player who did not play.
				const statsByPlayer = new Map();
				for (const player of [...homePlayers, ...awayPlayers]) {
					const minutes = Number(player.min);
					if (!Number.isFinite(minutes)) continue;
					statsByPlayer.set(String(player.player_id), { upTime: minutes * 60 });
				}
				wnbaStartingLineupsByGame.set(gameId, {
					homeTeamId, awayTeamId, home: homeStarters, away: awayStarters,
					rosterByTeam: {
						[homeTeamId]: homePlayers.map((player) => ({ id: String(player.player_id), name: String(player.player_name || '') })),
						[awayTeamId]: awayPlayers.map((player) => ({ id: String(player.player_id), name: String(player.player_name || '') })),
					},
					statsByPlayer,
				});
			}
		}

		// CBA period-start lineups come from the box score's per-game starter flag. The PBP
		// roster payload's `gameStart` is season-level and must not seed lineups.
		const cbaStartingLineupsByGame = new Map();
		// Sanitized row and break-row diagnostics gathered by the transformer per game.
		const cbaPbpDiagnostics = { substitutionsDropped: 0, deletedBreakRowGames: 0, deletedBreakRows: 0 };
		// Supplement provider coverage and the same-game player crosswalk summary.
		const cbaCrosswalk = { supplements: 0, rows: 0, verified: 0, unmatched: 0, ambiguous: 0 };
		if (league.toLowerCase().startsWith('cba')) {
			for (const [gameId, players] of playersByGame) {
				const game = catalogGamesById.get(String(gameId));
				if (!game) continue;
				const homeTeamId = String(game.home_team_id ?? '');
				const awayTeamId = String(game.away_team_id ?? '');
				const startersFor = (teamId) => players
					.filter((player) => String(player.team_id) === teamId && String(player.start_position || '').trim())
					.map((player) => String(player.player_id));
				const home = startersFor(homeTeamId);
				const away = startersFor(awayTeamId);
				if (home.length !== 5 || away.length !== 5 || new Set(home).size !== 5 || new Set(away).size !== 5) continue;
				// Box-score rows bound the candidate pool for period-break lineup derivation.
				const rosterFor = (teamId) => players
					.filter((player) => String(player.team_id) === teamId)
					.map((player) => String(player.player_id));
				// The box score's exact upTime and plusMinus are the only per-player
				// targets that can separate candidate start fives the substitution log
				// alone leaves ambiguous. Synthetic Team/Bench rows are not players.
				const statsByPlayer = new Map();
				for (const player of players) {
					const playerId = String(player.player_id);
					if (playerId.endsWith('_team')) continue;
					if (player.up_time === null || player.up_time === undefined) continue;
					if (player.plus_minus === null || player.plus_minus === undefined) continue;
					const upTime = Number(player.up_time);
					const plusMinus = Number(player.plus_minus);
					if (!Number.isFinite(upTime) || !Number.isFinite(plusMinus)) continue;
					statsByPlayer.set(playerId, { upTime, plusMinus });
				}
				const lineupContext = {
					home, away,
					rosterByTeam: { [homeTeamId]: rosterFor(homeTeamId), [awayTeamId]: rosterFor(awayTeamId) },
					rosterBySide: { home: rosterFor(homeTeamId), away: rosterFor(awayTeamId) },
					statsByPlayer,
				};
				// A second provider's supplement supplies the period-break fives the official
				// feed deletes; its declared fives still pass the sub replay and box targets.
				const supplement = await readCbaSupplement(year, gameId);
				if (supplement) {
					lineupContext.periodStarts = supplement.periodStarts;
					// Break substitutions arrive in canonical ids, so the transformer can
					// apply them without a second name resolution.
					const substitutionsByPeriod = new Map();
					for (const sub of supplement.substitutions) {
						const list = substitutionsByPeriod.get(sub.period) || [];
						list.push([sub.inId, sub.outId]);
						substitutionsByPeriod.set(sub.period, list);
					}
					lineupContext.periodSubstitutions = substitutionsByPeriod;
					const crosswalk = buildCbaPlayerCrosswalk({
						gameId,
						seasonId: String(year),
						homeTeamId,
						awayTeamId,
						canonicalRows: players.map((player) => ({
							playerId: String(player.player_id),
							playerName: String(player.player_name || ''),
							teamId: String(player.team_id),
						})),
						supplement,
					});
					cbaCrosswalk.supplements += 1;
					cbaCrosswalk.rows += crosswalk.summary.rows;
					cbaCrosswalk.verified += crosswalk.summary.verified;
					cbaCrosswalk.unmatched += crosswalk.summary.unmatched;
					cbaCrosswalk.ambiguous += crosswalk.summary.ambiguous;
				}
				cbaStartingLineupsByGame.set(String(gameId), lineupContext);
			}
			console.log(`🏀 Loaded ${cbaStartingLineupsByGame.size} CBA box-score starter lineups for PBP reconstruction.`);
		}

		let transformFn;
		if (league.toLowerCase().startsWith('wnba')) {
			const { transformWnbaPbp } = await import('../scrapers/wnba/pbp/WnbaPbpTransformer.mjs');
			transformFn = (gameId, rawData) => {
				const lineupContext = wnbaStartingLineupsByGame.get(String(gameId)) || null;
				const result = transformWnbaPbp(gameId, rawData, `WNBA${year}`, lineupContext);
				if (!lineupContext) result.stints = [];
				return result;
			};
		} else if (league.toLowerCase().startsWith('nba')) {
			const { transformNbaPbp } = await import('../scrapers/nba/pbp/NbaPbpTransformer.mjs');
			transformFn = (gameId, rawData) => {
				const lineupContext = nbaStartingLineupsByGame.get(String(gameId)) || null;
				const result = transformNbaPbp(gameId, rawData, `NBA${year}`, lineupContext);
				if (!lineupContext) result.stints = [];
				return result;
			};
		} else if (league.toLowerCase().startsWith('nbl')) {
			const { transformNblPbp } = await import('../scrapers/nbl/pbp/NblPbpTransformer.mjs');
			transformFn = (gameId, rawData) => transformNblPbp(gameId, rawData, `NBL${year}`);
		} else if (league.toLowerCase().startsWith('bleague')) {
			const { transformBLeaguePbp } = await import('../scrapers/bleague/pbp/BLeaguePbpTransformer.mjs');
			transformFn = (gameId, rawData) => transformBLeaguePbp(gameId, rawData, `BLEAGUE${year}`, canonicalTeamsByGame.get(String(gameId)) || null);
		} else if (league.toLowerCase().startsWith('cba')) {
			const { transformCbaPbp } = await import('../scrapers/cba/pbp/CbaPbpTransformer.mjs');
			transformFn = (gameId, rawData) => {
				const lineupContext = cbaStartingLineupsByGame.get(String(gameId)) || null;
				const result = transformCbaPbp(gameId, rawData, rawData?.competitionId === 'cba_club_cup' ? 'cba_club_cup' : `CBA${year}`, lineupContext);
				// No trustworthy starters means no trustworthy stints.
				if (!lineupContext) result.stints = [];
				if (result?.diagnostics) {
					cbaPbpDiagnostics.substitutionsDropped += Number(result.diagnostics.substitutionsDropped) || 0;
					const deleted = Array.isArray(result.diagnostics.deletedBreakRows) ? result.diagnostics.deletedBreakRows : [];
					if (deleted.length > 0) {
						cbaPbpDiagnostics.deletedBreakRowGames += 1;
						cbaPbpDiagnostics.deletedBreakRows += deleted.length;
					}
				}
				return result;
			};
		} else if (league.toLowerCase().startsWith('europe')) {
			const { transformEuroleaguePbp } = await import('../scrapers/europe/pbp/EuroleaguePbpTransformer.mjs');
			const { transformAcbPbp } = await import('../scrapers/europe/pbp/AcbPbpTransformer.mjs');
			const { transformLnbPbp } = await import('../scrapers/europe/pbp/LnbPbpTransformer.mjs');
			const { transformLbaPbp } = await import('../scrapers/europe/pbp/LbaPbpTransformer.mjs');
			const { transformGblPbp } = await import('../scrapers/europe/pbp/GblPbpTransformer.mjs');
			const { transformBblPbp } = await import('../scrapers/europe/pbp/BblPbpTransformer.mjs');
			const { transformLklPbp } = await import('../scrapers/europe/pbp/LklPbpTransformer.mjs');
			const { transformAbaPbp } = await import('../scrapers/europe/pbp/AbaPbpTransformer.mjs');
			const { transformBnxtPbp } = await import('../scrapers/europe/pbp/BnxtPbpTransformer.mjs');
			const { transformKorisliigaPbp, extractKorisliigaWidgetStarterContext, korisliigaPlayerIds } = await import('../scrapers/europe/pbp/KorisliigaPbpTransformer.mjs');

			const requestedCompetitionIds = requestedComps.split(',').map(value => value.trim());
			transformFn = (gameId, rawData) => {
				const clean = String(gameId || '').trim();
				const prefixComp = ({ E: 'euroleague', U: 'eurocup', B: 'bcl', A: 'acb', L: 'lnb', I: 'lba', G: 'gbl', D: 'bbl', K: 'lkl', V: 'aba', N: 'bnxt', F: 'korisliiga' })[getEuropeGamePrefix(clean)] || '';
				const compId = rawData && rawData.competitionId ? String(rawData.competitionId).toLowerCase() : prefixComp || requestedCompetitionIds.find(comp => comp && comp !== 'all') || '';
				const prefix = getEuropeGamePrefix(clean);

				if (prefix === 'A' || clean.includes('_acb_') || compId.includes('acb')) {
					return transformAcbPbp(gameId, rawData);
				}
				if (prefix === 'L' || clean.includes('_lnb_') || compId.includes('lnb')) {
					return transformLnbPbp(gameId, rawData);
				}
				if (prefix === 'I' || clean.includes('_lba_') || compId.includes('lba')) {
					return transformLbaPbp(gameId, rawData);
				}
				if (prefix === 'G' || clean.includes('_gbl_') || compId.includes('gbl')) {
					return transformGblPbp(gameId, rawData);
				}
				if (prefix === 'D' || clean.includes('_bbl_') || compId.includes('bbl')) {
					return transformBblPbp(gameId, rawData);
				}
				if (prefix === 'K' || clean.includes('_lkl_') || compId.includes('lkl')) {
					return transformLklPbp(gameId, rawData);
				}
				if (prefix === 'V' || clean.includes('_aba_') || compId.includes('aba')) {
					return transformAbaPbp(gameId, rawData);
				}
				if (prefix === 'N' || clean.includes('_bnxt_') || compId.includes('bnxt')) {
					// The lineup state machine must run on canonical roster ids: the
					// provider spells one player two ways inside a game.
					const teams = canonicalTeamsByGame.get(String(gameId)) || null;
					const roster = playersByGame.get(String(gameId)) || [];
					const resolvePlayer = teams && roster.length > 0
						? createBnxtAliasResolver(roster, teams)
						: null;
					return transformBnxtPbp(gameId, rawData, teams, resolvePlayer);
				}
				if (prefix === 'F' || clean.includes('_korisliiga_') || compId.includes('korisliiga') || compId.includes('korisliiga')) {
					// The declared opening five and the provider-id crosswalk both come from
					// the same statistics tab, so they are read together with the events.
					// The catalog roster is the naming authority for a roster identifier,
					// so it is passed too; the crosswalk only bridges names the tab
					// carries and the roster spells out.
					return transformKorisliigaPbp(
						gameId,
						rawData,
						extractKorisliigaWidgetStarterContext(rawData),
						korisliigaPlayerIds(rawData, playersByGame.get(String(gameId)) || null)
					);
				}
				return transformEuroleaguePbp(gameId, rawData, canonicalTeamsByGame.get(String(gameId)) || null);
			};
		} else {
			throw new Error(`PBP transformation not implemented for league: ${league}`);
		}

		for (const { dir, fileName } of jsonFilesMap) {
			const filePath = path.join(dir, fileName);
			try {
				const content = await fs.readFile(filePath, 'utf8');
				const rawData = JSON.parse(content);
				if (!rawData) continue;
				const gameId = String(rawData.source === 'sportradar_widget_pbp' && rawData.gameId
					? rawData.gameId
					: fileName.replace(/\.sportradar_widget\.json$/, '').replace(/\.json$/, ''));
				if (rawData.source === 'period_scores' && widgetGameIds.has(gameId)) continue;
				const result = transformFn(gameId, rawData);
				if (league.toLowerCase().startsWith('europe') && rawData.source === 'fiba_livestats') {
					const canonicalTeams = canonicalTeamsByGame.get(String(gameId));
					if (canonicalTeams) {
						for (const event of result?.events || []) {
							if (event.team_id === '1') event.team_id = canonicalTeams.homeTeamId;
							else if (event.team_id === '2') event.team_id = canonicalTeams.awayTeamId;
						}
					}
				}
				let events = result && Array.isArray(result.events) ? result.events : [];
				let stints = result && Array.isArray(result.stints) ? result.stints : [];
				let archiveSource = rawData;
				const catalogGame = catalogGamesById.get(String(gameId));
				let unmappedPbpTeamCount = 0;
				if (!catalogGame && canonicalCatalogAvailable && !league.toLowerCase().startsWith('nba')) {
					events = [];
					stints = [];
					archiveSource = { source: `source_unavailable:missing_canonical_schedule:${rawData?.source || 'provider'}` };
				}
				if (catalogGame) {
					({ unmappedCount: unmappedPbpTeamCount } = normalizePbpTeamIdentities(league, rawData, canonicalTeamsByGame.get(String(gameId)), events));
				}
				if (catalogGame?.competition_id === 'bnxt' && events.length && unmappedPbpTeamCount === 0) {
					const teams = canonicalTeamsByGame.get(String(gameId));
					const roster = playersByGame.get(String(gameId)) || [];
					if (teams && roster.length > 0) {
						const resolved = resolveBnxtPbpIdentities(gameId, events, stints, roster, teams);
						events = resolved.events;
						stints = resolved.stints;
						if (resolved.summary.ambiguous || resolved.summary.unmatched || resolved.summary.quarantinedLineupSides) {
							console.warn(`⚠️ BNXT identity resolution for ${gameId}: ${JSON.stringify(resolved.summary)}`);
						}
					}
				}
				if (unmappedPbpTeamCount > 0) {
					events = [];
					stints = [];
					archiveSource = { source: `source_unavailable:unmapped_team_identity:${rawData?.source || 'provider'}:${unmappedPbpTeamCount}` };
				}
				if (events.length && catalogGame?.game_state === 'final') {
					// Each league transformer has already normalized chronological order while
					// preserving its source sequence for same-clock plays. Re-sorting event IDs
					// lexically here can reverse numeric provider sequence values (e.g. 9 vs 60).
					if (!terminalScoreMatchesCatalog(events, catalogGame)) {
						events = [];
						stints = [];
						archiveSource = { source: `source_unavailable:partial_or_score_mismatch:${rawData?.source || 'provider'}` };
					}
				}
				const competitionByPrefix = { E: 'euroleague', U: 'eurocup', B: 'bcl', A: 'acb', L: 'lnb', I: 'lba', G: 'gbl', D: 'bbl', K: 'lkl', V: 'aba', N: 'bnxt', F: 'korisliiga' };
				const archiveCompetition = catalogGame?.competition_id || (league.toLowerCase().startsWith('europe') ? competitionByPrefix[getEuropeGamePrefix(gameId)] : league.toLowerCase());
				allArchives.push(classifyPbpArchive(gameId, archiveSource, events.length, new Date().toISOString(), archiveCompetition || null));
				if (result && Array.isArray(result.events)) {
					allEvents.push(...events);
				}
				if (result && Array.isArray(result.stints)) {
					allStints.push(...stints);
				}
			} catch (err) {
				console.error(`❌ Failed to transform PBP file ${filePath}:`, err);
				throw err;
			}
		}
		if (league.toLowerCase().startsWith('cba')) {
			if (cbaPbpDiagnostics.substitutionsDropped > 0 || cbaPbpDiagnostics.deletedBreakRows > 0) {
				console.log(`🏀 CBA PBP sanitation: dropped ${cbaPbpDiagnostics.substitutionsDropped} impossible substitution row(s); the feed deleted ${cbaPbpDiagnostics.deletedBreakRows} period-break row(s) across ${cbaPbpDiagnostics.deletedBreakRowGames} game(s).`);
			}
			if (cbaCrosswalk.rows > 0) {
				console.log(`🏀 CBA supplement crosswalk: ${cbaCrosswalk.supplements} supplement(s), ${cbaCrosswalk.rows} row(s) (${cbaCrosswalk.verified} verified, ${cbaCrosswalk.unmatched} unmatched, ${cbaCrosswalk.ambiguous} ambiguous).`);
			} else if (cbaCrosswalk.supplements === 0) {
				console.log('🏀 CBA supplement crosswalk: no period-break supplements found; second-provider fives are unavailable.');
			}
		}
		try {
			const catalogPath = dataPath('transformed', league, String(year), 'transformed.json');
			const catalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
			const archiveByGame = new Map(allArchives.map((archive) => [archive.game_id, archive]));
			for (const game of (catalog.games?.length ? catalog.games : catalog.europe_games?.length ? catalog.europe_games : catalog.catalog_games || [])) {
				if (game.game_state !== 'final' || archiveByGame.has(String(game.id))) continue;
				const unavailable = classifyPbpArchive(game.id, { source: 'source_unavailable:no cached PBP payload' }, 0, new Date().toISOString(), game.competition_id || null);
				allArchives.push(unavailable);
			}
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}

		const pbpResult = { events: allEvents, stints: allStints, archives: allArchives };
		const cacheKey = requestedComps && requestedComps !== 'all' ? requestedComps.replaceAll(',', '_') : 'all';
		const cacheDir = path.resolve(outputDirectory, league, 'pbp', cacheKey, String(year));
		await fs.mkdir(cacheDir, { recursive: true });
		const cachePath = path.join(cacheDir, 'transformed.json');
		await fs.writeFile(cachePath, JSON.stringify(pbpResult, null, 2), 'utf8');

		console.log(`💾 Transformed PBP output cached to ${cachePath}`);
		console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${allEvents.length} event rows and ${allStints.length} stint rows.\n`);

		return pbpResult;
	}

	if (league.toLowerCase().startsWith('europe')) {
		const europeSchedules = options.schedules || (options.schedule ? [options.schedule] : []);
		const europeCompetitionFilter = requestedComps === 'all' ? null : requestedComps.split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
		if (!europeSchedules.length) {
			const scheduleCompetitions = europeCompetitionFilter || [...new Set(Object.values(EUROPE_LEAGUE_REGISTRY).flatMap(config => config.competitions))];
			for (const competition of scheduleCompetitions) {
				try {
					europeSchedules.push(JSON.parse(await fs.readFile(dataPath('raw', 'europe', `schedule_${competition}_${year}.json`), 'utf8')));
				} catch {
					// Some registered European providers do not expose a full season schedule.
				}
			}
		}
		const verifiedFinalGameIds = [];
		if (europeCompetitionFilter?.includes('korisliiga')) {
			const pbpDir = path.resolve('data/raw/europe/pbp/korisliiga', String(year));
			const schedule = europeSchedules.find((entry) => String(entry?.competitionId || '').toLowerCase() === 'korisliiga');
			const fixtures = new Map((schedule?.games || []).map((fixture) => [String(fixture.game_public_id), fixture]));
			for (const file of await fs.readdir(pbpDir).catch(() => [])) {
				if (!file.endsWith('.json')) continue;
				const rawPbp = JSON.parse(await fs.readFile(path.join(pbpDir, file), 'utf8'));
				const gameId = String(rawPbp.gameId || '');
				const fixture = fixtures.get(gameId.slice(gameId.indexOf('_') + 1));
				const actions = Array.isArray(rawPbp.actions) ? rawPbp.actions : [];
				const terminal = actions.at(-1);
				if (fixture?.localDate && fixture.score_a !== null && fixture.score_a !== undefined && fixture.score_b !== null && fixture.score_b !== undefined
					&& Number(terminal?.homeScore) === Number(fixture.score_a) && Number(terminal?.awayScore) === Number(fixture.score_b)) {
					verifiedFinalGameIds.push(gameId);
				}
			}
		}
		const result = await transformEurope(rawDir, year, {
			...(europeCompetitionFilter ? { competitions: europeCompetitionFilter } : {}),
			...(europeSchedules.length ? { schedules: europeSchedules } : {}),
			verifiedFinalGameIds,
			windowIds,
		});

		// Apply supplemental overrides if present
		try {
			const overridesPath = path.resolve('config', `${league}_overrides.json`);
			const overridesContent = await fs.readFile(overridesPath, 'utf8');
			const overrides = JSON.parse(overridesContent);
			console.log(`🔧 Applying game score overrides from ${overridesPath}...`);
			for (const team of result.teams) {
				const gameOverride = overrides[team.game_id];
				if (gameOverride && gameOverride[team.team_id] !== undefined) {
					team.pts = Number(gameOverride[team.team_id]);
				}
			}
		} catch (e) {
			// Ignore if not present
		}

		// Cache the transformed data to disk
		const cacheDir = path.resolve(outputDirectory, league, String(year));
		await fs.mkdir(cacheDir, { recursive: true });
		const cachePath = path.join(cacheDir, 'transformed.json');
		await fs.writeFile(cachePath, JSON.stringify(result, null, 2), 'utf8');

		console.log(`💾 Transformed output cached to ${cachePath}`);
		console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${result.players.length} player rows, ${result.teams.length} team rows, and referential mappings.\n`);

		return result;
	}

	if (league.toLowerCase() === 'cba' || league.toLowerCase().startsWith('cba')) {
		let schedule = options.schedule;
		if (schedule === undefined) {
			schedule = [];
			const scheduleDir = path.resolve('data/raw', league, 'schedule', String(year));
			try {
				const snapshots = (await fs.readdir(scheduleDir))
					.filter((file) => file.startsWith('official_') && file.endsWith('.json'))
					.sort()
					.reverse();
				const byScheduleId = new Map();
				for (const file of snapshots) {
					const snapshot = JSON.parse(await fs.readFile(path.join(scheduleDir, file), 'utf8'));
					for (const game of Array.isArray(snapshot.games) ? snapshot.games : []) {
						const scheduleId = String(game.scheduleId || '').trim();
						if (scheduleId && !byScheduleId.has(scheduleId)) byScheduleId.set(scheduleId, game);
					}
				}
				schedule = [...byScheduleId.values()];
			} catch (error) {
				// Older CBA archives may have no official schedule snapshot. The transformer
				// will quarantine rows without enough metadata rather than invent identity.
			}
		}
		const result = await transformCBA(rawDir, year, { schedule, windowIds });

		// Apply generic system game score overrides if present
		try {
			const overridesPath = path.resolve('config', `${league}_overrides.json`);
			const overridesContent = await fs.readFile(overridesPath, 'utf8');
			const overrides = JSON.parse(overridesContent);
			console.log(`🔧 Applying game score overrides from ${overridesPath}...`);
			for (const team of result.teams) {
				const gameOverride = overrides[team.game_id];
				if (gameOverride && gameOverride[team.team_id] !== undefined) {
					console.log(`🔧 Overriding team ${team.team_id} score in game ${team.game_id} to ${gameOverride[team.team_id]}`);
					team.pts = Number(gameOverride[team.team_id]);
				}
			}
		} catch (e) {
			// Ignore if file doesn't exist or is unparseable
		}

		// Cache the transformed data to disk
		const cacheDir = path.resolve(outputDirectory, league, String(year));
		await fs.mkdir(cacheDir, { recursive: true });
		const cachePath = path.join(cacheDir, 'transformed.json');
		await fs.writeFile(cachePath, JSON.stringify(result, null, 2), 'utf8');

		console.log(`💾 Transformed output cached to ${cachePath}`);
		console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${result.players.length} player rows and ${result.teams.length} team rows.\n`);

		return result;
	}

	if (league.toLowerCase() === 'bleague' || league.toLowerCase().startsWith('bleague')) {
		// Test and scratch leagues read only their own schedule capture; never inherit the
		// production B.League schedule when their directory has none.
		let bleagueSchedule = options.schedule;
		if (bleagueSchedule === undefined) {
			try {
				bleagueSchedule = JSON.parse(await fs.readFile(dataPath('raw', league, `schedule_${year}.json`), 'utf8'));
			} catch {
				bleagueSchedule = league.toLowerCase() === 'bleague' ? undefined : [];
			}
		}
		const result = await transformBLeague(rawDir, year, { schedule: bleagueSchedule, windowIds });
		result.games = result.games || [];

		// Apply generic system game score overrides if present
		try {
			const overridesPath = path.resolve('config', `${league}_overrides.json`);
			const overridesContent = await fs.readFile(overridesPath, 'utf8');
			const overrides = JSON.parse(overridesContent);
			console.log(`🔧 Applying game score overrides from ${overridesPath}...`);
			for (const team of result.teams) {
				const gameOverride = overrides[team.game_id];
				if (gameOverride && gameOverride[team.team_id] !== undefined) {
					console.log(`🔧 Overriding team ${team.team_id} score in game ${team.game_id} to ${gameOverride[team.team_id]}`);
					team.pts = Number(gameOverride[team.team_id]);
				}
			}
		} catch (e) {
			// Ignore if file doesn't exist or is unparseable
		}

		// Cache the transformed data to disk
		const cacheDir = path.resolve(outputDirectory, league, String(year));
		await fs.mkdir(cacheDir, { recursive: true });
		const cachePath = path.join(cacheDir, 'transformed.json');
		await fs.writeFile(cachePath, JSON.stringify(result, null, 2), 'utf8');

		console.log(`💾 Transformed output cached to ${cachePath}`);
		console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${result.players.length} player rows and ${result.teams.length} team rows.\n`);

		return result;
	}

	let files = [];
	try {
		files = await fs.readdir(rawDir);
	} catch (error) {
		console.warn(`⚠️ Raw data directory does not exist or cannot be read: ${rawDir}`);
		console.warn(`💡 Hint: Ensure you have executed Stage 1 [EXTRACT] first (e.g., node run.js --league=${league} --years=${year} --step=extract,transform,load)`);
		return { players: [], teams: [] };
	}

	const jsonFiles = filterWindowFiles(files, windowIds);
	console.log(`📂 Found ${jsonFiles.length} raw JSON files to transform.`);

	const allPlayers = [];
	const allTeams = [];
	const allGames = [];
	const catalogCompetitions = [];
	const catalogTeams = new Map();
	const catalogAliases = new Map();
	const catalogPlayers = new Map();
	const catalogGames = [];

	// Load Mexico team mappings config once outside the loop
	let mexicoMappings = {};
	if (league.toLowerCase() === 'mexico' || league.toLowerCase().startsWith('mexico')) {
		try {
			const mappingPath = path.resolve('config/mexico_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				mexicoMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load Mexico team mappings:', e.message);
		}
	}

	// Load Canada team mappings config once outside the loop
	let canadaMappings = {};
	if (league.toLowerCase() === 'canada' || league.toLowerCase().startsWith('canada')) {
		try {
			const mappingPath = path.resolve('config/canada_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				canadaMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load Canada team mappings:', e.message);
		}
	}

	// Load Puerto Rico team mappings config once outside the loop
	let puertoricoMappings = {};
	if (league.toLowerCase() === 'puertorico' || league.toLowerCase().startsWith('puertorico')) {
		try {
			const mappingPath = path.resolve('config/puertorico_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				puertoricoMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load Puerto Rico team mappings:', e.message);
		}
	}

	// Load South America team mappings config once outside the loop
	let southamericaMappings = {};
	if (league.toLowerCase() === 'southamerica' || league.toLowerCase().startsWith('southamerica')) {
		try {
			const mappingPath = path.resolve('config/southamerica_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				southamericaMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load South America team mappings:', e.message);
		}
	}

	// Load NBL team mappings config once outside the loop
	let nblMappings = {};
	let nblSchedule = options.schedule || null;
	const nblScheduleTeams = new Map();
	const nblTeamNames = new Map();
	if (league.toLowerCase() === 'nbl' || league.toLowerCase().startsWith('nbl')) {
		try {
			const mappingPath = path.resolve('config/nbl_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				nblMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load NBL team mappings:', e.message);
		}
		if (!nblSchedule) {
			try {
				// Read the schedule from this league's own capture directory, so a test or
				// scratch league never inherits the production NBL schedule file.
				nblSchedule = JSON.parse(await fs.readFile(path.resolve('data/raw', league, `schedule_${year}.json`), 'utf8'));
			} catch {
				nblSchedule = null;
			}
		}
		const scheduleRows = Array.isArray(nblSchedule?.data) ? nblSchedule.data : Array.isArray(nblSchedule) ? nblSchedule : [];
		for (const match of scheduleRows) {
			for (const team of [match?.home_team, match?.away_team]) {
				if (!team) continue;
				const name = BaseNormalizer.cleanString(team.name || team.external_team_name || '');
				const canonicalId = nblMappings[name.toUpperCase()] || name.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				for (const key of [team.external_id, team.id]) if (key !== undefined && key !== null) nblScheduleTeams.set(String(key), team);
				if (name) nblTeamNames.set(name.toUpperCase(), canonicalId);
			}
		}
	}

	// Play-by-play period boundaries are event evidence for a game's real length. A
	// roster sum can under- or over-count by a few minutes, but an overtime period
	// cannot exist unless the game actually played one. Captured periods therefore
	// outrank the roster rule wherever the provider recorded them, and they settle the
	// games whose two teams derive different lengths from their own rosters.
	const nblOvertimePeriodsByGame = new Map();
	if (league.toLowerCase() === 'nbl' || league.toLowerCase().startsWith('nbl')) {
		const pbpDirectory = path.resolve('data/raw', league, 'pbp', String(year));
		for (const pbpFile of await fs.readdir(pbpDirectory).catch(() => [])) {
			if (!pbpFile.endsWith('.json')) continue;
			try {
				const payload = JSON.parse(await fs.readFile(path.join(pbpDirectory, pbpFile), 'utf8'));
				const events = Array.isArray(payload?.data?.play_by_play) ? payload.data.play_by_play : [];
				if (events.length === 0) continue;
				const overtimePeriods = new Set(events
					.filter(event => String(event?.period_type || '').toLowerCase() === 'overtime' || Number(event?.period) > 4)
					.map(event => String(event.period)));
				nblOvertimePeriodsByGame.set(pbpFile.replace(/\.json$/, ''), overtimePeriods.size);
			} catch {
				// An unreadable capture is not evidence; the roster rule still applies.
			}
		}
	}

	// Load Asia team mappings config once outside the loop
	let asiaMappings = {};
	if (league.toLowerCase() === 'asia' || league.toLowerCase().startsWith('asia')) {
		try {
			const mappingPath = path.resolve('config/asia_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				asiaMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load Asia team mappings:', e.message);
		}
	}

	for (const fileName of jsonFiles) {
		const filePath = path.join(rawDir, fileName);
		try {
			const content = await fs.readFile(filePath, 'utf8');
			const rawData = JSON.parse(content);

			if (!rawData) {
				continue;
			}

			const wnbaGameId = String(rawData.parameters?.GameID || rawData.gameId || '').trim();
			if (league.toLowerCase() === 'nba' && Number(rawData.gameStatus) !== 3) {
				console.log(`⏭️ [Transform] Skipping NBA box-score snapshot that is not final: ${fileName} (status ${rawData.gameStatus ?? 'unknown'})`);
				continue;
			}
			if (BaseNormalizer.isGameUnplayed(rawData, league)) {
				console.log(`⏭️ [Transform] Skipping unplayed/future game: ${fileName}`);
				continue;
			}

			if (league.toLowerCase() === 'wnba') {
				const gameId = wnbaGameId;
				if (!gameId) continue;
				const resultSets = Array.isArray(rawData.resultSets) ? rawData.resultSets : [];
				const teamSet = resultSets.find(set => set.name === 'TeamStats');
				const playerSet = resultSets.find(set => set.name === 'PlayerStats');
				const rawTeams = mapResultSet(teamSet);
				const rawPlayers = mapResultSet(playerSet);
				if (rawTeams.length > 0 && rawPlayers.length > 0 && Number(rawData.gameStatus) !== 1) {
					for (const team of rawTeams) {
						const teamId = String(team.TEAM_ID);
						const teamName = BaseNormalizer.cleanString(team.TEAM_NAME || team.TEAM_ABBREVIATION || teamId);
						allTeams.push({
							game_id: gameId, team_id: Number(team.TEAM_ID), team_name: teamName,
							team_abbreviation: BaseNormalizer.cleanString(team.TEAM_ABBREVIATION || ''),
							team_city: BaseNormalizer.cleanString(team.TEAM_CITY || ''), min: normalizeNullableMinutes(team.MIN),
							fgm: BaseNormalizer.toNullableNumber(team.FGM), fga: BaseNormalizer.toNullableNumber(team.FGA), fg_pct: BaseNormalizer.toNullableNumber(team.FG_PCT),
							fg3m: BaseNormalizer.toNullableNumber(team.FG3M), fg3a: BaseNormalizer.toNullableNumber(team.FG3A), fg3_pct: BaseNormalizer.toNullableNumber(team.FG3_PCT),
							ftm: BaseNormalizer.toNullableNumber(team.FTM), fta: BaseNormalizer.toNullableNumber(team.FTA), ft_pct: BaseNormalizer.toNullableNumber(team.FT_PCT),
							oreb: BaseNormalizer.toNullableNumber(team.OREB), dreb: BaseNormalizer.toNullableNumber(team.DREB), reb: BaseNormalizer.toNullableNumber(team.REB),
							ast: BaseNormalizer.toNullableNumber(team.AST), stl: BaseNormalizer.toNullableNumber(team.STL), blk: BaseNormalizer.toNullableNumber(team.BLK),
							tov: BaseNormalizer.toNullableNumber(team.TO), pf: BaseNormalizer.toNullableNumber(team.PF), pts: BaseNormalizer.toNullableNumber(team.PTS),
							plus_minus: BaseNormalizer.toNullableNumber(team.PLUS_MINUS),
							ts_pct: BaseNormalizer.calculateTSPct(BaseNormalizer.toNullableNumber(team.PTS), BaseNormalizer.toNullableNumber(team.FGA), BaseNormalizer.toNullableNumber(team.FTA)),
							efg_pct: BaseNormalizer.calculateEFGPct(BaseNormalizer.toNullableNumber(team.FGM), BaseNormalizer.toNullableNumber(team.FG3M), BaseNormalizer.toNullableNumber(team.FGA)),
							season: String(year), league: 'wnba', synced: 0,
						});
					}
					for (const player of rawPlayers) {
						if (!player.PLAYER_ID) continue;
						const pts = BaseNormalizer.toNullableNumber(player.PTS), fgm = BaseNormalizer.toNullableNumber(player.FGM), fga = BaseNormalizer.toNullableNumber(player.FGA);
						const fg3m = BaseNormalizer.toNullableNumber(player.FG3M), fg3a = BaseNormalizer.toNullableNumber(player.FG3A), fta = BaseNormalizer.toNullableNumber(player.FTA);
						const ftm = BaseNormalizer.toNullableNumber(player.FTM), oreb = BaseNormalizer.toNullableNumber(player.OREB), dreb = BaseNormalizer.toNullableNumber(player.DREB);
						const ast = BaseNormalizer.toNullableNumber(player.AST), stl = BaseNormalizer.toNullableNumber(player.STL), blk = BaseNormalizer.toNullableNumber(player.BLK);
						const pf = BaseNormalizer.toNullableNumber(player.PF), tov = BaseNormalizer.toNullableNumber(player.TO);
						const name = BaseNormalizer.cleanString(player.PLAYER_NAME || '');
						allPlayers.push({
							game_id: gameId, player_id: Number(player.PLAYER_ID), player_name: name,
							normalized_name: BaseNormalizer.normalizeName(name), team_id: Number(player.TEAM_ID),
							team_abbreviation: BaseNormalizer.cleanString(player.TEAM_ABBREVIATION || ''),
							team_city: BaseNormalizer.cleanString(player.TEAM_CITY || ''),
							start_position: BaseNormalizer.cleanString(player.START_POSITION || ''),
							comment: BaseNormalizer.cleanString(player.COMMENT || ''),
							min: normalizeNullableMinutes(player.MIN), fgm, fga,
							fg_pct: BaseNormalizer.toNullableNumber(player.FG_PCT), fg3m, fg3a, fg3_pct: BaseNormalizer.toNullableNumber(player.FG3_PCT),
							ftm, fta, ft_pct: BaseNormalizer.toNullableNumber(player.FT_PCT), oreb, dreb,
							reb: BaseNormalizer.toNullableNumber(player.REB), ast, stl, blk, tov, pf, pts,
							plus_minus: BaseNormalizer.toNullableNumber(player.PLUS_MINUS),
							ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
							efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
							game_score: BaseNormalizer.calculateGameScore(pts, fgm, fga, fta, ftm, oreb, dreb, stl, ast, blk, pf, tov),
							season: String(year), league: 'wnba', synced: 0,
						});
					}
				}
				continue;
			}

			if (league.toLowerCase() === 'mexico' || league.toLowerCase().startsWith('mexico')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveMexicoTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (mexicoMappings[upper]) {
						return mexicoMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processMexicoTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveMexicoTeam(rawTeamName);

					const players = teamObj.players || [];
					let fgm = 0, fga = 0, fg3m = 0, fg3a = 0, ftm = 0, fta = 0;
					let oreb = 0, dreb = 0, reb = 0, ast = 0, stl = 0, blk = 0, tov = 0, pf = 0;
					const pts = teamObj.score || 0;

					for (const p of players) {
						const pStats = p.statistics || {};
						fgm += Number(pStats.fgm ?? 0);
						fga += Number(pStats.fga ?? 0);
						fg3m += Number(pStats.fg3m ?? 0);
						fg3a += Number(pStats.fg3a ?? 0);
						ftm += Number(pStats.ftm ?? 0);
						fta += Number(pStats.fta ?? 0);
						oreb += Number(pStats.oreb ?? 0);
						dreb += Number(pStats.dreb ?? 0);
						reb += Number(pStats.reb ?? 0);
						ast += Number(pStats.ast ?? 0);
						stl += Number(pStats.stl ?? 0);
						blk += Number(pStats.blk ?? 0);
						tov += Number(pStats.tov ?? 0);
						pf += Number(pStats.pf ?? 0);
					}

					allTeams.push({
						game_id: gameId,
						team_id: canonicalTeamId,
						team_name: BaseNormalizer.cleanString(rawTeamName),
						team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
						team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
						min: '200:00',
						fgm,
						fga,
						fg_pct: fga > 0 ? Number((fgm / fga).toFixed(3)) : 0.0,
						fg3m,
						fg3a,
						fg3_pct: fg3a > 0 ? Number((fg3m / fg3a).toFixed(3)) : 0.0,
						ftm,
						fta,
						ft_pct: fta > 0 ? Number((ftm / fta).toFixed(3)) : 0.0,
						oreb,
						dreb,
						reb,
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: pts - otherScore,
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: 'mexico',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
						const pFgm = Number(pStats.fgm ?? 0);
						const pFga = Number(pStats.fga ?? 0);
						const pFg3m = Number(pStats.fg3m ?? 0);
						const pFg3a = Number(pStats.threePointersAttempted ?? pStats.fg3a ?? 0);
						const pFtm = Number(pStats.ftm ?? 0);
						const pFta = Number(pStats.fta ?? 0);
						const pOreb = Number(pStats.oreb ?? 0);
						const pDreb = Number(pStats.dreb ?? 0);
						const pReb = Number(pStats.reb ?? 0);
						const pAst = Number(pStats.ast ?? 0);
						const pStl = Number(pStats.stl ?? 0);
						const pBlk = Number(pStats.blk ?? 0);
						const pTov = Number(pStats.tov ?? 0);
						const pPf = Number(pStats.pf ?? 0);

						allPlayers.push({
							game_id: gameId,
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
							player_name: BaseNormalizer.cleanString(rawPlayerName),
							normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
							team_id: canonicalTeamId,
							team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
							team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
							start_position: '',
							comment: '',
							min: pStats.min ? String(BaseNormalizer.parseMinutesToFloat(pStats.min)) : null,
							fgm: pFgm,
							fga: pFga,
							fg_pct: pFga > 0 ? Number((pFgm / pFga).toFixed(3)) : 0.0,
							fg3m: pFg3m,
							fg3a: pFg3a,
							fg3_pct: pFg3a > 0 ? Number((pFg3m / pFg3a).toFixed(3)) : 0.0,
							ftm: pFtm,
							fta: pFta,
							ft_pct: pFta > 0 ? Number((pFtm / pFta).toFixed(3)) : 0.0,
							oreb: pOreb,
							dreb: pDreb,
							reb: pReb,
							ast: pAst,
							stl: pStl,
							blk: pBlk,
							tov: pTov,
							pf: pPf,
							pts: pPts,
							plus_minus: Number(pStats.plus_minus ?? 0.0),
							ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
							efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
							game_score: BaseNormalizer.calculateGameScore(
								pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
							),
							season: String(year),
							league: 'mexico',
							synced: 0
						});
					}
				};

				processMexicoTeam(rawData.homeTeam, true, awayScore);
				processMexicoTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'canada' || league.toLowerCase().startsWith('canada')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveCanadaTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (canadaMappings[upper]) {
						return canadaMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processCanadaTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveCanadaTeam(rawTeamName);

					const players = teamObj.players || [];
					let fgm = 0, fga = 0, fg3m = 0, fg3a = 0, ftm = 0, fta = 0;
					let oreb = 0, dreb = 0, reb = 0, ast = 0, stl = 0, blk = 0, tov = 0, pf = 0;
					const pts = teamObj.score || 0;

					for (const p of players) {
						const pStats = p.statistics || {};
						fgm += Number(pStats.fgm ?? 0);
						fga += Number(pStats.fga ?? 0);
						fg3m += Number(pStats.fg3m ?? 0);
						fg3a += Number(pStats.fg3a ?? 0);
						ftm += Number(pStats.ftm ?? 0);
						fta += Number(pStats.fta ?? 0);
						oreb += Number(pStats.oreb ?? 0);
						dreb += Number(pStats.dreb ?? 0);
						reb += Number(pStats.reb ?? 0);
						ast += Number(pStats.ast ?? 0);
						stl += Number(pStats.stl ?? 0);
						blk += Number(pStats.blk ?? 0);
						tov += Number(pStats.tov ?? 0);
						pf += Number(pStats.pf ?? 0);
					}

					allTeams.push({
						game_id: gameId,
						team_id: canonicalTeamId,
						team_name: BaseNormalizer.cleanString(rawTeamName),
						team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
						team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
						min: '200:00',
						fgm,
						fga,
						fg_pct: fga > 0 ? Number((fgm / fga).toFixed(3)) : 0.0,
						fg3m,
						fg3a,
						fg3_pct: fg3a > 0 ? Number((fg3m / fg3a).toFixed(3)) : 0.0,
						ftm,
						fta,
						ft_pct: fta > 0 ? Number((ftm / fta).toFixed(3)) : 0.0,
						oreb,
						dreb,
						reb,
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: isHome ? (pts - otherScore) : (pts - otherScore),
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: 'canada',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
						const pFgm = Number(pStats.fgm ?? 0);
						const pFga = Number(pStats.fga ?? 0);
						const pFg3m = Number(pStats.fg3m ?? 0);
						const pFg3a = Number(pStats.fg3a ?? 0);
						const pFtm = Number(pStats.ftm ?? 0);
						const pFta = Number(pStats.fta ?? 0);
						const pOreb = Number(pStats.oreb ?? 0);
						const pDreb = Number(pStats.dreb ?? 0);
						const pReb = Number(pStats.reb ?? 0);
						const pAst = Number(pStats.ast ?? 0);
						const pStl = Number(pStats.stl ?? 0);
						const pBlk = Number(pStats.blk ?? 0);
						const pTov = Number(pStats.tov ?? 0);
						const pPf = Number(pStats.pf ?? 0);

						allPlayers.push({
							game_id: gameId,
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
							player_name: BaseNormalizer.cleanString(rawPlayerName),
							normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
							team_id: canonicalTeamId,
							team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
							team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
							start_position: '',
							comment: '',
							min: pStats.min ? String(BaseNormalizer.parseMinutesToFloat(pStats.min)) : null,
							fgm: pFgm,
							fga: pFga,
							fg_pct: pFga > 0 ? Number((pFgm / pFga).toFixed(3)) : 0.0,
							fg3m: pFg3m,
							fg3a: pFg3a,
							fg3_pct: pFg3a > 0 ? Number((pFg3m / pFg3a).toFixed(3)) : 0.0,
							ftm: pFtm,
							fta: pFta,
							ft_pct: pFta > 0 ? Number((pFtm / pFta).toFixed(3)) : 0.0,
							oreb: pOreb,
							dreb: pDreb,
							reb: pReb,
							ast: pAst,
							stl: pStl,
							blk: pBlk,
							tov: pTov,
							pf: pPf,
							pts: pPts,
							plus_minus: Number(pStats.plus_minus ?? 0.0),
							ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
							efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
							game_score: BaseNormalizer.calculateGameScore(
								pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
							),
							season: String(year),
							league: 'canada',
							synced: 0
						});
					}
				};

				processCanadaTeam(rawData.homeTeam, true, awayScore);
				processCanadaTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'puertorico' || league.toLowerCase().startsWith('puertorico')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolvePuertoRicoTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (puertoricoMappings[upper]) {
						return puertoricoMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processPuertoRicoTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolvePuertoRicoTeam(rawTeamName);

					const players = teamObj.players || [];
					let fgm = 0, fga = 0, fg3m = 0, fg3a = 0, ftm = 0, fta = 0;
					let oreb = 0, dreb = 0, reb = 0, ast = 0, stl = 0, blk = 0, tov = 0, pf = 0;
					const pts = teamObj.score || 0;

					for (const p of players) {
						const pStats = p.statistics || {};
						fgm += Number(pStats.fgm ?? 0);
						fga += Number(pStats.fga ?? 0);
						fg3m += Number(pStats.fg3m ?? 0);
						fg3a += Number(pStats.fg3a ?? 0);
						ftm += Number(pStats.ftm ?? 0);
						fta += Number(pStats.fta ?? 0);
						oreb += Number(pStats.oreb ?? 0);
						dreb += Number(pStats.dreb ?? 0);
						reb += Number(pStats.reb ?? 0);
						ast += Number(pStats.ast ?? 0);
						stl += Number(pStats.stl ?? 0);
						blk += Number(pStats.blk ?? 0);
						tov += Number(pStats.tov ?? 0);
						pf += Number(pStats.pf ?? 0);
					}

					allTeams.push({
						game_id: gameId,
						team_id: canonicalTeamId,
						team_name: BaseNormalizer.cleanString(rawTeamName),
						team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
						team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
						min: '200:00',
						fgm,
						fga,
						fg_pct: fga > 0 ? Number((fgm / fga).toFixed(3)) : 0.0,
						fg3m,
						fg3a,
						fg3_pct: fg3a > 0 ? Number((fg3m / fg3a).toFixed(3)) : 0.0,
						ftm,
						fta,
						ft_pct: fta > 0 ? Number((ftm / fta).toFixed(3)) : 0.0,
						oreb,
						dreb,
						reb,
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: pts - otherScore,
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: 'puertorico',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
						const pFgm = Number(pStats.fgm ?? 0);
						const pFga = Number(pStats.fga ?? 0);
						const pFg3m = Number(pStats.fg3m ?? 0);
						const pFg3a = Number(pStats.fg3a ?? 0);
						const pFtm = Number(pStats.ftm ?? 0);
						const pFta = Number(pStats.fta ?? 0);
						const pOreb = Number(pStats.oreb ?? 0);
						const pDreb = Number(pStats.dreb ?? 0);
						const pReb = Number(pStats.reb ?? 0);
						const pAst = Number(pStats.ast ?? 0);
						const pStl = Number(pStats.stl ?? 0);
						const pBlk = Number(pStats.blk ?? 0);
						const pTov = Number(pStats.tov ?? 0);
						const pPf = Number(pStats.pf ?? 0);

						allPlayers.push({
							game_id: gameId,
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
							player_name: BaseNormalizer.cleanString(rawPlayerName),
							normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
							team_id: canonicalTeamId,
							team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
							team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
							start_position: '',
							comment: '',
							min: pStats.min ? String(BaseNormalizer.parseMinutesToFloat(pStats.min)) : null,
							fgm: pFgm,
							fga: pFga,
							fg_pct: pFga > 0 ? Number((pFgm / pFga).toFixed(3)) : 0.0,
							fg3m: pFg3m,
							fg3a: pFg3a,
							fg3_pct: pFg3a > 0 ? Number((pFg3m / pFg3a).toFixed(3)) : 0.0,
							ftm: pFtm,
							fta: pFta,
							ft_pct: pFta > 0 ? Number((pFtm / pFta).toFixed(3)) : 0.0,
							oreb: pOreb,
							dreb: pDreb,
							reb: pReb,
							ast: pAst,
							stl: pStl,
							blk: pBlk,
							tov: pTov,
							pf: pPf,
							pts: pPts,
							plus_minus: Number(pStats.plus_minus ?? 0.0),
							ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
							efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
							game_score: BaseNormalizer.calculateGameScore(
								pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
							),
							season: String(year),
							league: 'puertorico',
							synced: 0
						});
					}
				};

				processPuertoRicoTeam(rawData.homeTeam, true, awayScore);
				processPuertoRicoTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'southamerica' || league.toLowerCase().startsWith('southamerica')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveSouthAmericaTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (southamericaMappings[upper]) {
						return southamericaMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processSouthAmericaTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveSouthAmericaTeam(rawTeamName);

					const players = teamObj.players || [];
					let fgm = 0, fga = 0, fg3m = 0, fg3a = 0, ftm = 0, fta = 0;
					let oreb = 0, dreb = 0, reb = 0, ast = 0, stl = 0, blk = 0, tov = 0, pf = 0;
					const pts = teamObj.score || 0;

					for (const p of players) {
						const pStats = p.statistics || {};
						fgm += Number(pStats.fgm ?? 0);
						fga += Number(pStats.fga ?? 0);
						fg3m += Number(pStats.fg3m ?? 0);
						fg3a += Number(pStats.fg3a ?? 0);
						ftm += Number(pStats.ftm ?? 0);
						fta += Number(pStats.fta ?? 0);
						oreb += Number(pStats.oreb ?? 0);
						dreb += Number(pStats.dreb ?? 0);
						reb += Number(pStats.reb ?? 0);
						ast += Number(pStats.ast ?? 0);
						stl += Number(pStats.stl ?? 0);
						blk += Number(pStats.blk ?? 0);
						tov += Number(pStats.tov ?? 0);
						pf += Number(pStats.pf ?? 0);
					}

					allTeams.push({
						game_id: gameId,
						team_id: canonicalTeamId,
						team_name: BaseNormalizer.cleanString(rawTeamName),
						team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
						team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
						min: '200:00',
						fgm,
						fga,
						fg_pct: fga > 0 ? Number((fgm / fga).toFixed(3)) : 0.0,
						fg3m,
						fg3a,
						fg3_pct: fg3a > 0 ? Number((fg3m / fg3a).toFixed(3)) : 0.0,
						ftm,
						fta,
						ft_pct: fta > 0 ? Number((ftm / fta).toFixed(3)) : 0.0,
						oreb,
						dreb,
						reb,
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: pts - otherScore,
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: 'southamerica',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
						const pFgm = Number(pStats.fgm ?? 0);
						const pFga = Number(pStats.fga ?? 0);
						const pFg3m = Number(pStats.fg3m ?? 0);
						const pFg3a = Number(pStats.fg3a ?? 0);
						const pFtm = Number(pStats.ftm ?? 0);
						const pFta = Number(pStats.fta ?? 0);
						const pOreb = Number(pStats.oreb ?? 0);
						const pDreb = Number(pStats.dreb ?? 0);
						const pReb = Number(pStats.reb ?? 0);
						const pAst = Number(pStats.ast ?? 0);
						const pStl = Number(pStats.stl ?? 0);
						const pBlk = Number(pStats.blk ?? 0);
						const pTov = Number(pStats.tov ?? 0);
						const pPf = Number(pStats.pf ?? 0);

						allPlayers.push({
							game_id: gameId,
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
							player_name: BaseNormalizer.cleanString(rawPlayerName),
							normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
							team_id: canonicalTeamId,
							team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
							team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
							start_position: '',
							comment: '',
							min: pStats.min ? String(BaseNormalizer.parseMinutesToFloat(pStats.min)) : null,
							fgm: pFgm,
							fga: pFga,
							fg_pct: pFga > 0 ? Number((pFgm / pFga).toFixed(3)) : 0.0,
							fg3m: pFg3m,
							fg3a: pFg3a,
							fg3_pct: pFg3a > 0 ? Number((pFg3m / pFg3a).toFixed(3)) : 0.0,
							ftm: pFtm,
							fta: pFta,
							ft_pct: pFta > 0 ? Number((pFtm / pFta).toFixed(3)) : 0.0,
							oreb: pOreb,
							dreb: pDreb,
							reb: pReb,
							ast: pAst,
							stl: pStl,
							blk: pBlk,
							tov: pTov,
							pf: pPf,
							pts: pPts,
							plus_minus: Number(pStats.plus_minus ?? 0.0),
							ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
							efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
							game_score: BaseNormalizer.calculateGameScore(
								pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
							),
							season: String(year),
							league: 'southamerica',
							synced: 0
						});
					}
				};

				processSouthAmericaTeam(rawData.homeTeam, true, awayScore);
				processSouthAmericaTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'asia' || league.toLowerCase().startsWith('asia')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveAsiaTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (asiaMappings[upper]) {
						return asiaMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processAsiaTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveAsiaTeam(rawTeamName);

					const players = teamObj.players || [];
					let fgm = 0, fga = 0, fg3m = 0, fg3a = 0, ftm = 0, fta = 0;
					let oreb = 0, dreb = 0, reb = 0, ast = 0, stl = 0, blk = 0, tov = 0, pf = 0;
					const pts = teamObj.score || 0;

					for (const p of players) {
						const pStats = p.statistics || {};
						fgm += Number(pStats.fgm ?? 0);
						fga += Number(pStats.fga ?? 0);
						fg3m += Number(pStats.fg3m ?? 0);
						fg3a += Number(pStats.fg3a ?? 0);
						ftm += Number(pStats.ftm ?? 0);
						fta += Number(pStats.fta ?? 0);
						oreb += Number(pStats.oreb ?? 0);
						dreb += Number(pStats.dreb ?? 0);
						reb += Number(pStats.reb ?? 0);
						ast += Number(pStats.ast ?? 0);
						stl += Number(pStats.stl ?? 0);
						blk += Number(pStats.blk ?? 0);
						tov += Number(pStats.tov ?? 0);
						pf += Number(pStats.pf ?? 0);
					}

					allTeams.push({
						game_id: gameId,
						team_id: canonicalTeamId,
						team_name: BaseNormalizer.cleanString(rawTeamName),
						team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
						team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
						min: '200:00',
						fgm,
						fga,
						fg_pct: fga > 0 ? Number((fgm / fga).toFixed(3)) : 0.0,
						fg3m,
						fg3a,
						fg3_pct: fg3a > 0 ? Number((fg3m / fg3a).toFixed(3)) : 0.0,
						ftm,
						fta,
						ft_pct: fta > 0 ? Number((ftm / fta).toFixed(3)) : 0.0,
						oreb,
						dreb,
						reb,
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: pts - otherScore,
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: 'asia',
						synced: 0
					});

					let playerPtsSum = 0;
					const seenPlayerIds = new Map();
					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
						playerPtsSum += pPts;

						let basePlayerId = p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-');
						if (!basePlayerId) basePlayerId = 'unknown-player';

						let finalPlayerId = basePlayerId;
						const count = seenPlayerIds.get(basePlayerId) || 0;
						if (count > 0) {
							finalPlayerId = `${basePlayerId}-${count + 1}`;
						}
						seenPlayerIds.set(basePlayerId, count + 1);

						const pFgm = Number(pStats.fgm ?? 0);
						const pFga = Number(pStats.fga ?? 0);
						const pFg3m = Number(pStats.fg3m ?? 0);
						const pFg3a = Number(pStats.fg3a ?? 0);
						const pFtm = Number(pStats.ftm ?? 0);
						const pFta = Number(pStats.fta ?? 0);
						const pOreb = Number(pStats.oreb ?? 0);
						const pDreb = Number(pStats.dreb ?? 0);
						const pReb = Number(pStats.reb ?? 0);
						const pAst = Number(pStats.ast ?? 0);
						const pStl = Number(pStats.stl ?? 0);
						const pBlk = Number(pStats.blk ?? 0);
						const pTov = Number(pStats.tov ?? 0);
						const pPf = Number(pStats.pf ?? 0);

						allPlayers.push({
							game_id: gameId,
							player_id: finalPlayerId,
							player_name: BaseNormalizer.cleanString(rawPlayerName),
							normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
							team_id: canonicalTeamId,
							team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
							team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
							start_position: '',
							comment: '',
							min: pStats.min ? String(BaseNormalizer.parseMinutesToFloat(pStats.min)) : null,
							fgm: pFgm,
							fga: pFga,
							fg_pct: pFga > 0 ? Number((pFgm / pFga).toFixed(3)) : 0.0,
							fg3m: pFg3m,
							fg3a: pFg3a,
							fg3_pct: pFg3a > 0 ? Number((pFg3m / pFg3a).toFixed(3)) : 0.0,
							ftm: pFtm,
							fta: pFta,
							ft_pct: pFta > 0 ? Number((pFtm / pFta).toFixed(3)) : 0.0,
							oreb: pOreb,
							dreb: pDreb,
							reb: pReb,
							ast: pAst,
							stl: pStl,
							blk: pBlk,
							tov: pTov,
							pf: pPf,
							pts: pPts,
							plus_minus: Number(pStats.plus_minus ?? 0.0),
							ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
							efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
							game_score: BaseNormalizer.calculateGameScore(
								pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
							),
							season: String(year),
							league: 'asia',
							synced: 0
						});
					}

					// Points Reconciliation: Check for variance between team total score and player point sums
					const variance = pts - playerPtsSum;
					if (variance !== 0 && pts > 0) {
						allPlayers.push({
							game_id: gameId,
							player_id: `${canonicalTeamId}_team`,
							player_name: 'Team/Bench',
							normalized_name: 'Team/Bench',
							team_id: canonicalTeamId,
							team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
							team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
							start_position: '',
							comment: 'Points Variance Reconciliation',
							min: '0.0',
							fgm: 0,
							fga: 0,
							fg_pct: 0.0,
							fg3m: 0,
							fg3a: 0,
							fg3_pct: 0.0,
							ftm: 0,
							fta: 0,
							ft_pct: 0.0,
							oreb: 0,
							dreb: 0,
							reb: 0,
							ast: 0,
							stl: 0,
							blk: 0,
							tov: 0,
							pf: 0,
							pts: variance,
							plus_minus: 0.0,
							ts_pct: 0.0,
							efg_pct: 0.0,
							game_score: variance,
							season: String(year),
							league: 'asia',
							synced: 0
						});
					}
				};

				processAsiaTeam(rawData.homeTeam, true, awayScore);
				processAsiaTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'nbl' || league.toLowerCase().startsWith('nbl')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveNblTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (nblMappings[upper]) {
						return nblMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = BaseNormalizer.toNullableNumber(rawData.homeTeam?.score);
				const awayScore = BaseNormalizer.toNullableNumber(rawData.awayTeam?.score);

				const processNblTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveNblTeam(rawTeamName);
					const officialTeam = nblScheduleTeams.get(String(teamObj.teamId || ''));
					const teamAbbreviation = officialTeam?.team_code || '';

					const players = teamObj.players || [];
					const fgm = sumNullablePlayerStat(players, 'fgm');
					const fga = sumNullablePlayerStat(players, 'fga');
					const fg3m = sumNullablePlayerStat(players, 'fg3m');
					const fg3a = sumNullablePlayerStat(players, 'fg3a', 'threePointersAttempted');
					const ftm = sumNullablePlayerStat(players, 'ftm');
					const fta = sumNullablePlayerStat(players, 'fta');
					const oreb = sumNullablePlayerStat(players, 'oreb');
					const dreb = sumNullablePlayerStat(players, 'dreb');
					const reb = sumNullablePlayerStat(players, 'reb');
					const ast = sumNullablePlayerStat(players, 'ast');
					const stl = sumNullablePlayerStat(players, 'stl');
					const blk = sumNullablePlayerStat(players, 'blk');
					const tov = sumNullablePlayerStat(players, 'tov');
					const pf = sumNullablePlayerStat(players, 'pf');
					const pts = BaseNormalizer.toNullableNumber(teamObj.score);
					const teamPlayerMinutes = players.reduce((sum, player) => sum + BaseNormalizer.parseMinutesToFloat(player.statistics?.min), 0);
					const capturedOvertimePeriods = nblOvertimePeriodsByGame.get(gameId);
					const gameMinutes = Number.isInteger(capturedOvertimePeriods)
						// One extra period is five players x five minutes = 25 team-minutes.
						? {
							minutes: NBL_REGULATION_TEAM_MINUTES + 25 * capturedOvertimePeriods,
							declared: NBL_REGULATION_TEAM_MINUTES,
							playerSum: teamPlayerMinutes,
							derived: capturedOvertimePeriods > 0,
						}
						: resolveTeamGameMinutes(NBL_REGULATION_TEAM_MINUTES, teamPlayerMinutes);

					allTeams.push({
						game_id: gameId,
						team_id: canonicalTeamId,
						team_name: BaseNormalizer.cleanString(rawTeamName),
						team_abbreviation: teamAbbreviation,
						team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
						min: formatTeamMinutes(gameMinutes.minutes),
						fgm,
						fga,
						fg_pct: nullableRate(fgm, fga),
						fg3m,
						fg3a,
						fg3_pct: nullableRate(fg3m, fg3a),
						ftm,
						fta,
						ft_pct: nullableRate(ftm, fta),
						oreb,
						dreb,
						reb,
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: pts === null || otherScore === null ? null : pts - otherScore,
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: 'nbl',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = BaseNormalizer.toNullableNumber(pStats.pts);
						const pFgm = BaseNormalizer.toNullableNumber(pStats.fgm);
						const pFga = BaseNormalizer.toNullableNumber(pStats.fga);
						const pFg3m = BaseNormalizer.toNullableNumber(pStats.fg3m);
						const pFg3a = BaseNormalizer.toNullableNumber(pStats.fg3a) ?? BaseNormalizer.toNullableNumber(pStats.threePointersAttempted);
						const pFtm = BaseNormalizer.toNullableNumber(pStats.ftm);
						const pFta = BaseNormalizer.toNullableNumber(pStats.fta);
						const pOreb = BaseNormalizer.toNullableNumber(pStats.oreb);
						const pDreb = BaseNormalizer.toNullableNumber(pStats.dreb);
						const pReb = BaseNormalizer.toNullableNumber(pStats.reb);
						const pAst = BaseNormalizer.toNullableNumber(pStats.ast);
						const pStl = BaseNormalizer.toNullableNumber(pStats.stl);
						const pBlk = BaseNormalizer.toNullableNumber(pStats.blk);
						const pTov = BaseNormalizer.toNullableNumber(pStats.tov);
						const pPf = BaseNormalizer.toNullableNumber(pStats.pf);

						allPlayers.push({
							game_id: gameId,
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
							player_name: BaseNormalizer.cleanString(rawPlayerName),
							normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
							team_id: canonicalTeamId,
							team_abbreviation: teamAbbreviation,
							team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
							start_position: '',
							comment: '',
							min: pStats.min ? String(BaseNormalizer.parseMinutesToFloat(pStats.min)) : null,
							fgm: pFgm,
							fga: pFga,
							fg_pct: nullableRate(pFgm, pFga),
							fg3m: pFg3m,
							fg3a: pFg3a,
							fg3_pct: nullableRate(pFg3m, pFg3a),
							ftm: pFtm,
							fta: pFta,
							ft_pct: nullableRate(pFtm, pFta),
							oreb: pOreb,
							dreb: pDreb,
							reb: pReb,
							ast: pAst,
							stl: pStl,
							blk: pBlk,
							tov: pTov,
							pf: pPf,
							pts: pPts,
							plus_minus: BaseNormalizer.toNullableNumber(pStats.plus_minus),
							ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
							efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
							game_score: BaseNormalizer.calculateGameScore(
								pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
							),
							season: String(year),
							league: 'nbl',
							synced: 0
						});
					}
				};

				processNblTeam(rawData.homeTeam, true, awayScore);
				processNblTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'nba') {
				// Direct flat Next.js structure parsing for NBA
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;
				const homeTeam = rawData.homeTeam;
				const awayTeam = rawData.awayTeam;

				const processNBATeam = (teamObj) => {
					if (!teamObj) return;
					const teamId = Number(teamObj.teamId || 0);
					const teamName = teamObj.teamName ? BaseNormalizer.cleanString(teamObj.teamName) : '';
					const teamCity = teamObj.teamCity ? BaseNormalizer.cleanString(teamObj.teamCity) : '';
					const teamAbbrev = teamObj.teamTricode ? BaseNormalizer.cleanString(teamObj.teamTricode) : '';

					const tStats = teamObj.statistics || {};
					const pts = BaseNormalizer.toNullableNumber(tStats.points);
					const fgm = BaseNormalizer.toNullableNumber(tStats.fieldGoalsMade);
					const fga = BaseNormalizer.toNullableNumber(tStats.fieldGoalsAttempted);
					const fg3m = BaseNormalizer.toNullableNumber(tStats.threePointersMade);
					const fg3a = BaseNormalizer.toNullableNumber(tStats.threePointersAttempted);
					const ftm = BaseNormalizer.toNullableNumber(tStats.freeThrowsMade);
					const fta = BaseNormalizer.toNullableNumber(tStats.freeThrowsAttempted);
					const oreb = BaseNormalizer.toNullableNumber(tStats.reboundsOffensive);
					const dreb = BaseNormalizer.toNullableNumber(tStats.reboundsDefensive);
					const stl = BaseNormalizer.toNullableNumber(tStats.steals);
					const ast = BaseNormalizer.toNullableNumber(tStats.assists);
					const blk = BaseNormalizer.toNullableNumber(tStats.blocks);
					const pf = BaseNormalizer.toNullableNumber(tStats.foulsPersonal);
					const tov = BaseNormalizer.toNullableNumber(tStats.turnovers);

					const fullTeamName = `${teamCity} ${teamName}`.trim();
					// Some official NBA payloads publish a partial team total ("0:00", "60:00",
					// "168:00") while every player row sums to 240. Resolve the length with the
					// same one-sided rule the other leagues use instead of trusting a
					// below-roster total.
					const rosterMinutes = (teamObj.players || []).reduce((sum, player) => {
						const minutes = BaseNormalizer.parseMinutesToFloat(player?.statistics?.minutes);
						return sum + (Number.isFinite(minutes) ? minutes : 0);
					}, 0);
					const gameMinutes = resolveTeamGameMinutes(
						BaseNormalizer.parseMinutesToFloat(tStats.minutes), rosterMinutes,
					);

					allTeams.push({
						game_id: gameId,
						team_id: teamId,
						team_name: fullTeamName,
						team_abbreviation: teamAbbrev,
						team_city: teamCity,
						// The NBA stores team minutes as a bare decimal string, unlike the
						// `MM:SS` vocabulary of the other leagues; keep that shape.
						min: gameMinutes.minutes === null ? null : String(gameMinutes.minutes),
						fgm,
						fga,
						fg_pct: BaseNormalizer.toNullableNumber(tStats.fieldGoalsPercentage),
						fg3m,
						fg3a,
						fg3_pct: BaseNormalizer.toNullableNumber(tStats.threePointersPercentage),
						ftm,
						fta,
						ft_pct: BaseNormalizer.toNullableNumber(tStats.freeThrowsPercentage),
						oreb,
						dreb,
						reb: BaseNormalizer.toNullableNumber(tStats.reboundsTotal),
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: BaseNormalizer.toNullableNumber(tStats.plusMinusPoints),
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: 'nba',
						synced: 0
					});

					const players = teamObj.players || [];

					// Deduplicate players with identical personIds by keeping the entry with played minutes
					const playersMap = new Map();
					for (const p of players) {
						const playerId = Number(p.personId || 0);
						if (!playerId) continue;

						if (!playersMap.has(playerId)) {
							playersMap.set(playerId, []);
						}
						playersMap.get(playerId).push(p);
					}

					const deduplicatedPlayers = [];
					for (const [playerId, group] of playersMap.entries()) {
						if (group.length === 1) {
							deduplicatedPlayers.push(group[0]);
						} else {
							// Find the first one with non-empty minutes
							const played = group.find(p => p.statistics?.minutes && p.statistics.minutes !== "");
							if (played) {
								deduplicatedPlayers.push(played);
							} else {
								// Fallback to the first one
								deduplicatedPlayers.push(group[0]);
							}
						}
					}

					for (const p of deduplicatedPlayers) {
						const playerId = Number(p.personId || 0);
						if (!playerId) continue;

						const firstName = p.firstName || '';
						const familyName = p.familyName || '';
						const rawPlayerName = `${firstName} ${familyName}`.trim();

						const pStats = p.statistics || {};
						const pPts = BaseNormalizer.toNullableNumber(pStats.points);
						const pFgm = BaseNormalizer.toNullableNumber(pStats.fieldGoalsMade);
						const pFga = BaseNormalizer.toNullableNumber(pStats.fieldGoalsAttempted);
						const pFg3m = BaseNormalizer.toNullableNumber(pStats.threePointersMade);
						const pFg3a = BaseNormalizer.toNullableNumber(pStats.threePointersAttempted);
						const pFtm = BaseNormalizer.toNullableNumber(pStats.freeThrowsMade);
						const pFta = BaseNormalizer.toNullableNumber(pStats.freeThrowsAttempted);
						const pOreb = BaseNormalizer.toNullableNumber(pStats.reboundsOffensive);
						const pDreb = BaseNormalizer.toNullableNumber(pStats.reboundsDefensive);
						const pStl = BaseNormalizer.toNullableNumber(pStats.steals);
						const pAst = BaseNormalizer.toNullableNumber(pStats.assists);
						const pBlk = BaseNormalizer.toNullableNumber(pStats.blocks);
						const pPf = BaseNormalizer.toNullableNumber(pStats.foulsPersonal);
						const pTov = BaseNormalizer.toNullableNumber(pStats.turnovers);

						allPlayers.push({
							game_id: gameId,
							player_id: playerId,
							player_name: BaseNormalizer.cleanString(rawPlayerName),
							normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
							team_id: teamId,
							team_abbreviation: teamAbbrev,
							team_city: teamCity,
							start_position: p.position ? BaseNormalizer.cleanString(p.position) : '',
							comment: p.comment ? BaseNormalizer.cleanString(p.comment) : '',
							min: pStats.minutes ? String(BaseNormalizer.parseMinutesToExactFloat(pStats.minutes)) : null,
							fgm: pFgm,
							fga: pFga,
						fg_pct: BaseNormalizer.toNullableNumber(pStats.fieldGoalsPercentage),
							fg3m: pFg3m,
							fg3a: pFg3a,
						fg3_pct: BaseNormalizer.toNullableNumber(pStats.threePointersPercentage),
							ftm: pFtm,
							fta: pFta,
						ft_pct: BaseNormalizer.toNullableNumber(pStats.freeThrowsPercentage),
							oreb: pOreb,
							dreb: pDreb,
							reb: BaseNormalizer.toNullableNumber(pStats.reboundsTotal),
							ast: pAst,
							stl: pStl,
							blk: pBlk,
							tov: pTov,
							pf: pPf,
							pts: pPts,
							plus_minus: BaseNormalizer.toNullableNumber(pStats.plusMinusPoints),
							ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
							efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
							game_score: BaseNormalizer.calculateGameScore(
								pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
							),
							season: String(year),
							league: 'nba',
							synced: 0
						});
					}
				};

				processNBATeam(rawData.homeTeam);
				processNBATeam(rawData.awayTeam);
			} else {
				if (!Array.isArray(rawData.resultSets)) {
					continue;
				}

				const playerStatsSet = rawData.resultSets.find(s => s.name === 'PlayerStats');
				const teamStatsSet = rawData.resultSets.find(s => s.name === 'TeamStats');

				const rawPlayers = mapResultSet(playerStatsSet);
				const rawTeams = mapResultSet(teamStatsSet);

				// Transform Players
				for (const p of rawPlayers) {
					const gameId = String(p.GAME_ID || '').trim();
					const playerId = Number(p.PLAYER_ID || 0);

					if (!gameId || !playerId) continue;

					const pts = Number(p.PTS ?? 0);
					const fgm = Number(p.FGM ?? 0);
					const fga = Number(p.FGA ?? 0);
					const fg3m = Number(p.FG3M ?? 0);
					const fg3a = Number(p.FG3A ?? 0);
					const ftm = Number(p.FTM ?? 0);
					const fta = Number(p.FTA ?? 0);
					const oreb = Number(p.OREB ?? 0);
					const dreb = Number(p.DREB ?? 0);
					const stl = Number(p.STL ?? 0);
					const ast = Number(p.AST ?? 0);
					const blk = Number(p.BLK ?? 0);
					const pf = Number(p.PF ?? 0);
					const tov = Number(p.TO ?? p.TOV ?? p.TURNOVERS ?? 0); // Handle TO/TOV keyword variations safely

					allPlayers.push({
						game_id: gameId,
						player_id: playerId,
						player_name: p.PLAYER_NAME ? BaseNormalizer.cleanString(p.PLAYER_NAME) : '',
						normalized_name: p.PLAYER_NAME ? BaseNormalizer.normalizeName(p.PLAYER_NAME) : '',
						team_id: Number(p.TEAM_ID || 0),
						team_abbreviation: p.TEAM_ABBREVIATION ? BaseNormalizer.cleanString(p.TEAM_ABBREVIATION) : '',
						team_city: p.TEAM_CITY ? BaseNormalizer.cleanString(p.TEAM_CITY) : '',
						start_position: p.START_POSITION ? BaseNormalizer.cleanString(p.START_POSITION) : '',
						comment: p.COMMENT ? BaseNormalizer.cleanString(p.COMMENT) : '',
						min: p.MIN ? String(p.MIN).trim() : null,
						fgm,
						fga,
						fg_pct: Number(p.FG_PCT ?? 0.0),
						fg3m,
						fg3a,
						fg3_pct: Number(p.FG3_PCT ?? 0.0),
						ftm,
						fta,
						ft_pct: Number(p.FT_PCT ?? 0.0),
						oreb,
						dreb,
						reb: Number(p.REB ?? 0),
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: Number(p.PLUS_MINUS ?? 0.0),
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						game_score: BaseNormalizer.calculateGameScore(
							pts, fgm, fga, fta, ftm, oreb, dreb, stl, ast, blk, pf, tov
						),
						season: String(year),
						league: String(league),
						synced: 0
					});
				}

				// Transform Teams
				for (const t of rawTeams) {
					const gameId = String(t.GAME_ID || '').trim();
					const teamId = Number(t.TEAM_ID || 0);

					if (!gameId || !teamId) continue;

					const pts = Number(t.PTS ?? 0);
					const fgm = Number(t.FGM ?? 0);
					const fga = Number(t.FGA ?? 0);
					const fg3m = Number(t.FG3M ?? 0);
					const fg3a = Number(t.FG3A ?? 0);
					const ftm = Number(t.FTM ?? 0);
					const fta = Number(t.FTA ?? 0);
					const oreb = Number(t.OREB ?? 0);
					const dreb = Number(t.DREB ?? 0);
					const stl = Number(t.STL ?? 0);
					const ast = Number(t.AST ?? 0);
					const blk = Number(t.BLK ?? 0);
					const pf = Number(t.PF ?? 0);
					const tov = Number(t.TO ?? t.TOV ?? t.TURNOVERS ?? 0);

					allTeams.push({
						game_id: gameId,
						team_id: teamId,
						team_name: t.TEAM_NAME ? BaseNormalizer.cleanString(t.TEAM_NAME) : '',
						team_abbreviation: t.TEAM_ABBREVIATION ? BaseNormalizer.cleanString(t.TEAM_ABBREVIATION) : '',
						team_city: t.TEAM_CITY ? BaseNormalizer.cleanString(t.TEAM_CITY) : '',
						min: t.MIN ? String(t.MIN).trim() : null,
						fgm,
						fga,
						fg_pct: Number(t.FG_PCT ?? 0.0),
						fg3m,
						fg3a,
						fg3_pct: Number(t.FG3_PCT ?? 0.0),
						ftm,
						fta,
						ft_pct: Number(t.FT_PCT ?? 0.0),
						oreb,
						dreb,
						reb: Number(t.REB ?? 0),
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: Number(t.PLUS_MINUS ?? 0.0),
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: String(league),
						synced: 0
					});
				}
			}
		} catch (error) {
			console.error(`❌ Failed to transform file ${filePath}:`, error);
			throw error;
		}
	}
	if (league.toLowerCase() === 'nba') {
		const scheduleGames = new Map();
		let schedule;
		try {
			const { NBAScraper } = await import('../scrapers/nba/nba.mjs');
			schedule = await new NBAScraper().getSeasonSchedule(year);
		} catch (error) {
			console.warn(`⚠️ NBA schedule cache unavailable for ${year}; games catalog will be empty until extraction downloads it.`);
		}
		const addGame = (game, id, date, home, away) => {
			if (!id || !date || !home?.tid || !away?.tid) return;
			const statusCode = Number(game.gameStatus ?? game.st);
			const statusText = String(game.gameStatusText ?? game.stt ?? '').toLowerCase();
			const isFinal = statusCode === 3 || /final/.test(statusText);
			const postponed = String(game.postponedStatus ?? '').toUpperCase() === 'Y' || String(game.ppdst ?? '').toUpperCase() === 'P';
			const gameState = isFinal ? 'final' : postponed ? 'postponed' : /cancel/.test(statusText) ? 'cancelled' : statusCode === 2 || /progress|live/.test(statusText) ? 'live' : 'scheduled';
			let boxScore = null;
			if (isFinal) {
				try { boxScore = JSON.parse(fsSync.readFileSync(path.resolve(options.sourceDirectory || 'data/raw/nba', String(year), `${id}.json`), 'utf8')); } catch { boxScore = null; }
			}
			const boxHome = Number(boxScore?.homeTeam?.statistics?.points ?? boxScore?.homeTeam?.score);
			const boxAway = Number(boxScore?.awayTeam?.statistics?.points ?? boxScore?.awayTeam?.score);
			const hasBoxScore = boxScore?.gameStatus === 3 && Number.isFinite(boxHome) && Number.isFinite(boxAway);
			const isSpecialEvent = String(game.gameSubtype || '').toLowerCase() === 'in-season-knockout'
				|| String(id).startsWith('006')
				|| /championship/i.test(String(game.gameSubLabel || ''));
			const eventName = isSpecialEvent
				? [game.gameLabel, game.gameSubLabel].filter(Boolean).join(' ').trim() || 'NBA Cup Championship'
				: null;
			scheduleGames.set(String(id), {
				id: String(id), competition_id: 'nba', season_id: String(year), game_date: String(date).slice(0, 10),
				home_team_id: String(home.tid), away_team_id: String(away.tid),
				home_score: isFinal && hasBoxScore ? boxHome : isFinal && Number.isFinite(Number(home.s)) && home.s !== '' ? Number(home.s) : null,
				away_score: isFinal && hasBoxScore ? boxAway : isFinal && Number.isFinite(Number(away.s)) && away.s !== '' ? Number(away.s) : null,
				game_state: gameState,
				scheduled_start: game.gameDateTimeUTC || game.gameDateUTC || null,
				event_type: isSpecialEvent ? 'special_event' : 'league_game',
				event_name: eventName,
				is_special_event: isSpecialEvent ? 1 : 0,
			});
		};
		if (Array.isArray(schedule?.lscd)) {
			for (const month of schedule.lscd) for (const game of month?.mscd?.g || []) addGame(game, game.gid, game.gdte, game.h, game.v);
		} else if (Array.isArray(schedule?.leagueSchedule?.gameDates)) {
			for (const date of schedule.leagueSchedule.gameDates) for (const game of date?.games || []) {
				const home = game.homeTeam || {};
				const away = game.awayTeam || {};
				addGame(game, game.gameId, game.gameDateUTC || game.gameDateTimeUTC || date.gameDate, { tid: home.teamId, s: home.score }, { tid: away.teamId, s: away.score });
			}
		}
		const transformedScheduleIds = new Set();
		// Keep every source schedule row, including games whose box score is not available yet.
		// The API's live feed routing needs canonical game IDs before the first completed-game ETL.
		for (const [gameId, scheduleGame] of scheduleGames) {
			allGames.push(scheduleGame);
			transformedScheduleIds.add(gameId);
		}
		for (const gameId of new Set(allTeams.map(team => String(team.game_id)))) {
			if (transformedScheduleIds.has(gameId)) continue;
			const gameTeams = allTeams.filter(team => String(team.game_id) === gameId);
			if (gameTeams.length !== 2) continue;
			const rawGame = JSON.parse(await fs.readFile(path.join(rawDir, `${gameId}.json`), 'utf8'));
			const dateValue = rawGame.gameDateTimeUTC || rawGame.gameDate || rawGame.gameTimeUTC;
			const dateMatch = String(rawGame.gameCode || '').match(/^(\d{4})(\d{2})(\d{2})\//);
			const date = dateValue ? String(dateValue).slice(0, 10) : (dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : '');
			if (!date) continue;
			const home = rawGame.homeTeam;
			const away = rawGame.awayTeam;
			if (!home?.teamId || !away?.teamId) continue;
			allGames.push({
				id: gameId, competition_id: 'nba', season_id: String(year), game_date: date,
				home_team_id: String(home.teamId), away_team_id: String(away.teamId),
				home_score: Number(home.statistics?.points ?? 0), away_score: Number(away.statistics?.points ?? 0)
			});
		}
	}

	const result = { players: allPlayers, teams: allTeams, games: allGames };
	if (league.toLowerCase() === 'wnba') {
		const catalog = new Map(catalogGames.map(game => [game.id, game]));
		let schedule = options.schedule || null;
		if (!schedule) {
			try {
				schedule = JSON.parse(await fs.readFile(path.resolve('data/raw/wnba', `schedule_${year}.json`), 'utf8'));
			} catch {
				schedule = null;
			}
		}
		const scheduleGames = Array.isArray(schedule?.lscd)
			? schedule.lscd.flatMap(month => month?.mscd?.g || [])
			: Array.isArray(schedule?.leagueSchedule?.gameDates)
				? schedule.leagueSchedule.gameDates.flatMap(date => (date?.games || []).map(game => ({ ...game, _scheduleDate: date.gameDate })))
				: [];
		for (const game of scheduleGames) {
			const id = String(game.gid || game.gameId || '').trim();
			const home = game.h || game.homeTeam || {};
			const away = game.v || game.awayTeam || {};
			const homeId = String(home.tid || home.teamId || '');
			const awayId = String(away.tid || away.teamId || '');
			const rawDate = game.gdte || game.gameDateUTC || game.gameDateTimeUTC || game.gameDateEst || game._scheduleDate || '';
			const date = String(rawDate).slice(0, 10);
			if (!id || !date || !homeId || !awayId) continue;
			const statusCode = Number(game.gameStatus ?? game.st);
			const statusText = String(game.gameStatusText ?? game.stt ?? '').toLowerCase();
			const isFinal = statusCode === 3 || /final/.test(statusText);
			const postponedFlag = String(game.postponedStatus ?? '').toUpperCase() === 'Y';
			for (const [teamId, sourceTeam] of [[homeId, home], [awayId, away]]) {
				if (!catalogTeams.has(teamId)) {
					const name = BaseNormalizer.cleanString(sourceTeam.tn || sourceTeam.teamName || sourceTeam.tc || teamId);
					catalogTeams.set(teamId, { id: teamId, canonical_name: name, country_code: 'US', primary_domestic_league_id: 'wnba' });
				}
			}
			if (!catalogCompetitions.length) catalogCompetitions.push({ id: 'wnba', name: "Women's National Basketball Association", type: 'league' });
			const prior = catalog.get(id);
			catalog.set(id, {
				id, competition_id: 'wnba', season_id: `WNBA${year}`, game_date: date,
				home_team_id: homeId, away_team_id: awayId,
				home_score: prior?.home_score ?? (isFinal && Number.isFinite(Number(home.score ?? home.s)) ? Number(home.score ?? home.s) : null),
				away_score: prior?.away_score ?? (isFinal && Number.isFinite(Number(away.score ?? away.s)) ? Number(away.score ?? away.s) : null),
				game_state: isFinal ? 'final' : postponedFlag ? 'postponed' : /cancel/.test(statusText) ? 'cancelled' : 'scheduled',
				scheduled_start: game.gameDateTimeUTC || game.gameDateUTC || null,
			});
		}
		result.games = [...catalog.values()].sort((a, b) => a.game_date.localeCompare(b.game_date) || a.id.localeCompare(b.id));
		result.competitions = catalogCompetitions;
		result.catalog_teams = [...catalogTeams.values()];
	}
	if (league.toLowerCase() === 'nbl' || league.toLowerCase().startsWith('nbl')) {
		const schedule = nblSchedule;
		const scheduleRows = Array.isArray(schedule?.data) ? schedule.data : Array.isArray(schedule) ? schedule : [];
		const includedMatches = new Map();
		for (const match of scheduleRows) {
			const matchType = String(match?.match_type ?? '').toLowerCase();
			const seasonType = String(match?.season?.season_type ?? match?.season_type ?? '').toLowerCase();
			const isInSeasonTournament = seasonType === 'in_season';
			// Rosetta tags NBL finals as the singular `final`. Exclude practice/test/preseason
			// season types so exhibition fixtures are not catalogued as league games.
			const isExhibition = ['preseason', 'practice', 'test'].includes(seasonType);
			const isRegularOrPostseason = !isExhibition
				&& (['regular', 'regular_season', 'postseason', 'playoffs', 'final', 'finals'].includes(matchType)
					|| ['regular', 'postseason', 'playoffs', 'final', 'finals'].includes(seasonType));
			if (!match?.id || (!isRegularOrPostseason && !isInSeasonTournament)) continue;
			const home = match.home_team || {};
			const away = match.away_team || {};
			const resolveScheduleTeam = (source) => {
				const name = BaseNormalizer.cleanString(source?.name || source?.external_team_name || '');
				const canonicalId = nblMappings[name.toUpperCase()] || name.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				const team = { id: canonicalId, canonical_name: name || canonicalId, country_code: 'AU', primary_domestic_league_id: 'nbl', abbreviation: String(source?.team_code || '') || null };
				catalogTeams.set(canonicalId, team);
				for (const alias of [name, source?.team_code, source?.id, source?.external_id, source?.external_team_name]) {
					if (alias !== undefined && alias !== null && String(alias).trim()) catalogAliases.set(String(alias).trim(), { alias: String(alias).trim(), team_id: canonicalId });
				}
				for (const key of [source?.external_id, source?.id]) if (key !== undefined && key !== null) nblScheduleTeams.set(String(key), source);
				if (name) nblTeamNames.set(name.toUpperCase(), canonicalId);
				return canonicalId;
			};
			const homeId = resolveScheduleTeam(home);
			const awayId = resolveScheduleTeam(away);
			const rawDate = match.start_time_datetime || match.start_time || match.startTime || '';
			const gameDate = String(rawDate).slice(0, 10);
			if (!gameDate) continue;
			const scheduledStart = nblLocalStartToUtc(rawDate, match.venue?.timezone);
			const id = `O${year}_${match.id}`;
			const status = String(match.match_status ?? match.matchStatus ?? match.status ?? '').toLowerCase();
			const isFinal = /^(complete|completed|final|finalized|closed)$/.test(status);
			const homeScore = match.home_score;
			const awayScore = match.away_score;
			const eventName = isInSeasonTournament
				? String(match.season?.name || match.season?.season_name || match.event_name || 'NBL Blitz')
				: null;
			includedMatches.set(id, {
				id, competition_id: 'nbl', season_id: String(year), game_date: gameDate,
				home_team_id: homeId, away_team_id: awayId,
				scheduled_start: scheduledStart,
				home_score: isFinal && homeScore !== null && homeScore !== undefined && homeScore !== '' && Number.isFinite(Number(homeScore)) ? Number(homeScore) : null,
				away_score: isFinal && awayScore !== null && awayScore !== undefined && awayScore !== '' && Number.isFinite(Number(awayScore)) ? Number(awayScore) : null,
				event_type: isInSeasonTournament ? 'in_season_tournament' : 'league_game',
				event_name: eventName, is_special_event: isInSeasonTournament ? 1 : 0,
				game_state: isFinal ? 'final' : /postponed/.test(status) ? 'postponed' : /cancel/.test(status) ? 'cancelled' : 'scheduled',
			});
		}
		if (includedMatches.size > 0) {
			// This filtered official season schedule is authoritative for the competition/season.
			// Stage 3 uses this scope to prune legacy catalog rows (for example old preseason
			// records) that an upsert-only load would otherwise preserve forever.
			result.authoritative_catalog_scopes = [{ competition_id: 'nbl', season_id: String(year) }];
			catalogCompetitions.push({ id: 'nbl', name: 'National Basketball League', type: 'league' });
			const includedGameIds = new Set(includedMatches.keys());
			for (let index = allTeams.length - 1; index >= 0; index--) {
				const stat = allTeams[index];
				const sourceId = String(stat.game_id || '').replace(/^O\d{4}_/, '');
				const canonicalGameId = `O${year}_${sourceId}`;
				if (!includedGameIds.has(canonicalGameId)) {
					allTeams.splice(index, 1);
					continue;
				}
				stat.game_id = canonicalGameId;
				const knownTeamId = nblTeamNames.get(String(stat.team_name || '').toUpperCase());
				if (knownTeamId) stat.team_id = knownTeamId;
			}
			for (let index = allPlayers.length - 1; index >= 0; index--) {
				const stat = allPlayers[index];
				const sourceId = String(stat.game_id || '').replace(/^O\d{4}_/, '');
				const canonicalGameId = `O${year}_${sourceId}`;
				if (!includedGameIds.has(canonicalGameId)) {
					allPlayers.splice(index, 1);
					continue;
				}
				stat.game_id = canonicalGameId;
				const knownTeamId = nblTeamNames.get(String(stat.team_id || '').toUpperCase());
				if (knownTeamId) stat.team_id = knownTeamId;
			}
		}
		if (includedMatches.size === 0) {
			// Degraded catalog recovery for historical/test runs that have boxscores but no
			// official schedule cache. These rows are limited to completed raw games.
			console.warn(`⚠️ NBL official schedule cache is unavailable for ${year}; deriving catalog rows from completed boxscores only.`);
			for (const gameId of new Set(allTeams.map(team => String(team.game_id)))) {
				const gameTeams = allTeams.filter(team => String(team.game_id) === gameId);
				if (gameTeams.length !== 2) continue;
				let rawGame;
				try {
					rawGame = JSON.parse(await fs.readFile(path.join(rawDir, `${gameId}.json`), 'utf8'));
				} catch {
					continue;
				}
				const gameDate = String(rawGame.gameDate || rawGame.gameDateTimeUTC || '').slice(0, 10);
				if (!gameDate) continue;
				const canonicalGameId = gameId.startsWith(`O${year}_`) ? gameId : `O${year}_${gameId.replace(/^.*_/, '')}`;
				for (const player of allPlayers) {
					if (String(player.game_id) === gameId) player.game_id = canonicalGameId;
				}
				for (const team of gameTeams) {
					const teamId = String(team.team_id);
					catalogTeams.set(teamId, { id: teamId, canonical_name: team.team_name, country_code: 'AU', primary_domestic_league_id: 'nbl' });
					for (const alias of [team.team_name, team.team_abbreviation]) {
						if (alias) catalogAliases.set(String(alias), { alias: String(alias), team_id: teamId });
					}
					team.game_id = canonicalGameId;
				}
				const resolveFallbackTeam = (name) => nblMappings[String(name || '').toUpperCase()] || String(name || '').toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				const homeId = resolveFallbackTeam(rawGame.homeTeam?.teamName || gameTeams[0].team_name);
				const awayId = resolveFallbackTeam(rawGame.awayTeam?.teamName || gameTeams[1].team_name);
				const status = String(rawGame.status || rawGame.gameStatus || '').toLowerCase();
				const hasScore = Number.isFinite(Number(rawGame.homeTeam?.score)) && Number.isFinite(Number(rawGame.awayTeam?.score));
				includedMatches.set(canonicalGameId, {
					id: canonicalGameId, competition_id: 'nbl', season_id: String(year), game_date: gameDate,
					home_team_id: homeId, away_team_id: awayId,
					home_score: /final|complete|closed/.test(status) || hasScore ? Number(rawGame.homeTeam.score) : null,
					away_score: /final|complete|closed/.test(status) || hasScore ? Number(rawGame.awayTeam.score) : null,
					event_type: 'league_game', event_name: null, is_special_event: 0,
					game_state: /final|complete|closed/.test(status) || hasScore ? 'final' : 'scheduled',
				});
			}
			if (includedMatches.size > 0) catalogCompetitions.push({ id: 'nbl', name: 'National Basketball League', type: 'league' });
		}
		for (const player of allPlayers) {
			if (!player.player_id) continue;
			catalogPlayers.set(String(player.player_id), {
				id: String(player.player_id), canonical_name: String(player.player_name || player.player_id),
				normalized_name: String(player.normalized_name || BaseNormalizer.normalizeName(player.player_name || player.player_id)),
			});
		}
		catalogGames.push(...includedMatches.values());
		result.competitions = catalogCompetitions;
		result.catalog_teams = [...catalogTeams.values()];
		result.team_aliases = [...catalogAliases.values()];
		result.catalog_players = [...catalogPlayers.values()];
		result.games = catalogGames;
	}

	// Apply generic system game score overrides if present
	try {
		const overridesPath = path.resolve('config', `${league}_overrides.json`);
		const overridesContent = await fs.readFile(overridesPath, 'utf8');
		const overrides = JSON.parse(overridesContent);
		console.log(`🔧 Applying game score overrides from ${overridesPath}...`);
		for (const team of result.teams) {
			const gameOverride = overrides[team.game_id];
			if (gameOverride && gameOverride[team.team_id] !== undefined) {
				console.log(`🔧 Overriding team ${team.team_id} score in game ${team.game_id} to ${gameOverride[team.team_id]}`);
				team.pts = Number(gameOverride[team.team_id]);
			}
		}
	} catch (e) {
		// Ignore if file doesn't exist or is unparseable
	}

	// Cache the transformed data to disk
	const cacheDir = path.resolve(outputDirectory, league, String(year));
	await fs.mkdir(cacheDir, { recursive: true });
	const cachePath = path.join(cacheDir, 'transformed.json');
	await fs.writeFile(cachePath, JSON.stringify(result, null, 2), 'utf8');

	console.log(`💾 Transformed output cached to ${cachePath}`);
	console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${allPlayers.length} player rows and ${allTeams.length} team rows.\n`);

	return result;
}

/** Convert a provider-local wall time to an unambiguous UTC instant using its venue timezone. */
function nblLocalStartToUtc(value, timeZone) {
	if (!timeZone || typeof value !== 'string') return null;
	const match = value.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
	if (!match) return null;
	const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] || 0));
	let utc = target;
	const formatter = new Intl.DateTimeFormat('en-CA', {
		timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
		hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
	});
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			const fields = Object.fromEntries(formatter.formatToParts(new Date(utc)).map(part => [part.type, part.value]));
			const represented = Date.UTC(Number(fields.year), Number(fields.month) - 1, Number(fields.day), Number(fields.hour), Number(fields.minute), Number(fields.second));
			utc -= represented - utc - (target - utc);
		}
		return new Date(utc).toISOString();
	} catch {
		return null;
	}
}
