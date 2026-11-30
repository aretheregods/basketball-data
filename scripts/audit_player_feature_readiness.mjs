#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const LEAGUE_DATABASES = Object.freeze({
	NBA: 'NBA.sqlite',
	WNBA: 'WNBA.sqlite',
	EUROLEAGUE: 'EUROLEAGUE.sqlite',
	EUROCUP: 'EUROCUP.sqlite',
	BNXT: 'BNXT.sqlite',
	FINNISH_KORISLIIGA: 'FINNISH_KORSILIIGA.sqlite',
	BLEAGUE: 'BLEAGUE.sqlite',
	CBA: 'CBA.sqlite',
	NBL: 'NBL.sqlite',
});

const FIC_FIELDS = ['pts', 'reb', 'ast', 'stl', 'blk', 'fga', 'fgm', 'fta', 'ftm', 'tov'];
const USAGE_PLAYER_FIELDS = ['fga', 'fta', 'tov'];
const USAGE_TEAM_FIELDS = ['fga', 'fta', 'tov', 'min'];

/** @typedef {{ total: number, positiveMinutes: number, fic40Available: number, usageEstimateAvailable: number, positionPresent: number, playerIdsPresent: number }} PlayerCoverage */
/** @typedef {{ season: string, total: number, positiveMinutes: number, fic40Available: number, usageEstimateAvailable: number }} SeasonPlayerCoverage */
/** @typedef {{ totalEvents: number, actorIds: number, actorIdsMatchingGameRoster: number, actorIdsInCatalogGames: number, actorIdsInCatalogGamesMatchingRoster: number, secondaryIds: number, secondaryIdsMatchingGameRoster: number, secondaryIdsInCatalogGames: number, secondaryIdsInCatalogGamesMatchingRoster: number, teamIds: number, teamIdsMatchingCatalogSides: number }} EventIdentityCoverage */
/** @typedef {{ total: number, fiveOnFive: number, resolvedFiveOnFive: number, positivePossessions: number, positiveDuration: number, lineupPossessionCandidates: number, lineupPossessionCandidateGames: number, validImpactStints: number, validImpactGames: number, zeroDurationWithPoints: number, nonFiveWithPoints: number, nonFiveWithPositiveDuration: number, lineupShapeCounts: Record<string, number>, invalidPoints: number }} StintCoverage */
/** @typedef {{ malformedLineup: number, nonFivePlayerLineup: number, unresolvedRoster: number, missingCatalog: number, missingPbp: number, missingBox: number, nonPositiveDuration: number, nonPositivePossessions: number, invalidPoints: number }} StintFailureReasons */
/** @typedef {{ league: string, database: string, player: PlayerCoverage, seasons: SeasonPlayerCoverage[], events: EventIdentityCoverage, stints: StintCoverage, games: number, teamGameStats: number, pbpGames: number, pbpAndCatalogGames: number, pbpAndBoxScoreGames: number }} LeagueAudit */

/**
 * Parses provider minute values without inventing playing time.
 * Supports numeric minutes and MM:SS strings.
 * @param {unknown} raw - Provider minute value.
 * @returns {number | null} Positive minutes, or null when absent/invalid.
 */
export function parseMinutes(raw) {
	if (typeof raw !== 'string' && typeof raw !== 'number') return null;
	const value = String(raw).trim();
	if (!value) return null;
	let minutes;
	if (value.includes(':')) {
		const parts = value.split(':');
		if (parts.length !== 2) return null;
		const [whole, seconds] = parts.map(Number);
		if (!Number.isFinite(whole) || !Number.isFinite(seconds) || whole < 0 || seconds < 0 || seconds >= 60) return null;
		minutes = whole + seconds / 60;
	} else {
		minutes = Number(value);
	}
	return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

/**
 * Reads SQLite table names for a schema-safe, read-only audit.
 * @param {DatabaseSync} db - Open source database.
 * @returns {Set<string>} Available table names.
 */
function tableNames(db) {
	return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name)));
}

/**
 * Reads column names from a fixed table in the ETL schema.
 * @param {DatabaseSync} db - Open source database.
 * @param {string} table - Table name from the fixed allowlist.
 * @returns {Set<string>} Available columns.
 */
function columnNames(db, table) {
	return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)));
}

/**
 * Returns a number only when the source value is finite.
 * @param {unknown} value - SQLite value.
 * @returns {number | null} Finite numeric value or null.
 */
function finiteNumber(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Normalizes a roster name for exact, punctuation-insensitive lineup-token matching.
 * @param {unknown} value - Player name or lineup token.
 * @returns {string} Normalized token.
 */
function normalizePlayerToken(value) {
	return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Builds exact and initial-plus-surname aliases for one provider roster name.
 * Aliases are later accepted only when they resolve to one roster identity.
 * @param {unknown} value - Provider player name.
 * @returns {string[]} Normalized, non-empty aliases.
 */
function playerNameAliases(value) {
	const raw = String(value ?? '').trim();
	if (!raw) return [];
	const aliases = new Set([normalizePlayerToken(raw)]);
	const parts = raw.split(/[\s,]+/).filter(Boolean);
	if (parts.length >= 2) {
		const familyName = raw.includes(',') ? parts[0] : parts.at(-1);
		const givenName = raw.includes(',') ? parts.slice(1).join(' ') : parts[0];
		const abbreviated = normalizePlayerToken(`${[...givenName][0] ?? ''} ${familyName}`);
		if (abbreviated) aliases.add(abbreviated);
	}
	return [...aliases].filter(Boolean);
}

/**
 * Resolves a five-player lineup to five unique players in the expected roster.
 * It accepts exact player IDs or normalized full/stat names, without fuzzy matching.
 * @param {unknown} lineup - Parsed lineup array.
 * @param {Map<string, Set<string>> | undefined} roster - Token to candidate player IDs.
 * @returns {boolean} True when all five tokens map uniquely to distinct roster players.
 */
function resolvesLineup(lineup, roster) {
	if (!Array.isArray(lineup) || !roster) return false;
	const resolved = [];
	for (const token of lineup) {
		const candidates = roster.get(String(token)) ?? roster.get(normalizePlayerToken(token));
		if (!candidates || candidates.size !== 1) return false;
		resolved.push([...candidates][0]);
	}
	return new Set(resolved).size === 5;
}

/**
 * Checks the structural five-player lineup shape before roster identity resolution.
 * @param {unknown} lineup - Parsed lineup array.
 * @returns {boolean} True for five unique non-placeholder tokens.
 */
function isFivePlayerLineup(lineup) {
	return Array.isArray(lineup)
		&& lineup.length === 5
		&& new Set(lineup.map(String)).size === 5
		&& lineup.every((value) => value !== null && String(value).trim() !== '' && String(value) !== '0');
}

/**
 * Counts usable player metrics and lineup exposure without mutating the source database.
 * Usage availability is a box-score estimate using 0.44 * FTA, not provider-measured USG%.
 * @param {DatabaseSync} db - Open source database.
 * @param {string} league - Registered league code.
 * @param {string} database - Database label for the report.
 * @returns {LeagueAudit} Aggregate feature-readiness evidence.
 */
export function auditDatabase(db, league, database = '<memory>') {
	const tables = tableNames(db);
	const playerColumns = tables.has('player_game_stats') ? columnNames(db, 'player_game_stats') : new Set();
	const teamColumns = tables.has('team_game_stats') ? columnNames(db, 'team_game_stats') : new Set();
	const requiredPlayer = ['game_id', 'team_id', 'player_id', 'player_name', 'start_position', 'season', 'min', ...FIC_FIELDS, ...USAGE_PLAYER_FIELDS];
	const requiredTeam = ['game_id', 'team_id', ...USAGE_TEAM_FIELDS];
	const missing = requiredPlayer.filter((field) => !playerColumns.has(field));
	if (missing.length) throw new Error(`${league} player_game_stats is missing required audit columns: ${missing.join(', ')}`);
	const missingTeam = requiredTeam.filter((field) => !teamColumns.has(field));
	if (missingTeam.length) throw new Error(`${league} team_game_stats is missing required audit columns: ${missingTeam.join(', ')}`);

	const teamRows = db.prepare('SELECT game_id,team_id,fga,fta,tov,min FROM team_game_stats').all();
	const teamByKey = new Map(teamRows.map((row) => [`${row.game_id}:${row.team_id}`, row]));
	const players = db.prepare(`SELECT game_id,team_id,player_id,player_name,start_position,season,min,${FIC_FIELDS.join(',')},${[...new Set(USAGE_PLAYER_FIELDS)].join(',')} FROM player_game_stats`).all();
	const player = /** @type {PlayerCoverage} */ ({ total: players.length, positiveMinutes: 0, fic40Available: 0, usageEstimateAvailable: 0, positionPresent: 0, playerIdsPresent: 0 });
	const seasonCoverage = new Map();
	for (const row of players) {
		const season = String(row.season ?? '<unknown>');
		if (!seasonCoverage.has(season)) seasonCoverage.set(season, { season, total: 0, positiveMinutes: 0, fic40Available: 0, usageEstimateAvailable: 0 });
		const seasonPlayer = seasonCoverage.get(season);
		seasonPlayer.total++;
		const playingMinutes = parseMinutes(row.min);
		if (playingMinutes === null) continue;
		player.positiveMinutes++;
		seasonPlayer.positiveMinutes++;
		if (row.player_id !== null && String(row.player_id).trim()) player.playerIdsPresent++;
		if (row.start_position !== null && String(row.start_position).trim()) player.positionPresent++;
		if (FIC_FIELDS.every((field) => finiteNumber(row[field]) !== null)) {
			player.fic40Available++;
			seasonPlayer.fic40Available++;
		}

		const team = teamByKey.get(`${row.game_id}:${row.team_id}`);
		if (!team) continue;
		const playerAttempts = ['fga', 'fta', 'tov'].map((field) => finiteNumber(row[field]));
		const teamValues = ['fga', 'fta', 'tov'].map((field) => finiteNumber(team[field]));
		const teamMinutes = parseMinutes(team.min);
		if (playerAttempts.some((value) => value === null) || teamValues.some((value) => value === null) || teamMinutes === null || playingMinutes > teamMinutes) continue;
		const [fga, fta, turnovers] = /** @type {number[]} */ (playerAttempts);
		const [teamFga, teamFta, teamTurnovers] = /** @type {number[]} */ (teamValues);
		const playerUse = fga + 0.44 * fta + turnovers;
		const teamUse = teamFga + 0.44 * teamFta + teamTurnovers;
		if (playerUse >= 0 && teamUse > 0 && teamMinutes > 0) {
			player.usageEstimateAvailable++;
			seasonPlayer.usageEstimateAvailable++;
		}
	}

	const games = tables.has('games') ? db.prepare('SELECT id,home_team_id,away_team_id FROM games').all() : [];
	const gameIds = new Set(games.map((row) => String(row.id)));
	const gameSides = new Map(games.map((row) => [String(row.id), { home: String(row.home_team_id), away: String(row.away_team_id) }]));
	const playerBoxGames = tables.has('player_game_stats')
		? new Set(db.prepare('SELECT DISTINCT game_id FROM player_game_stats').all().map((row) => String(row.game_id)))
		: new Set();
	const rosterByGameTeam = new Map();
	const playerIdsByGame = new Map();
	for (const row of db.prepare('SELECT game_id,team_id,player_id,player_name,normalized_name FROM player_game_stats').all()) {
		const key = `${row.game_id}:${row.team_id}`;
		if (!rosterByGameTeam.has(key)) rosterByGameTeam.set(key, new Map());
		const roster = rosterByGameTeam.get(key);
		const playerId = String(row.player_id ?? '');
		if (!playerId) continue;
		if (!playerIdsByGame.has(String(row.game_id))) playerIdsByGame.set(String(row.game_id), new Set());
		playerIdsByGame.get(String(row.game_id)).add(playerId);
		for (const token of [playerId, ...playerNameAliases(row.player_name), ...playerNameAliases(row.normalized_name)]) {
			if (!token) continue;
			if (!roster.has(token)) roster.set(token, new Set());
			roster.get(token).add(playerId);
		}
	}
	const pbpGameIds = tables.has('game_play_by_play')
		? new Set(db.prepare('SELECT DISTINCT game_id FROM game_play_by_play').all().map((row) => String(row.game_id)))
		: new Set();
	const eventRows = tables.has('game_play_by_play')
		? db.prepare('SELECT game_id,team_id,player_id,secondary_player_id FROM game_play_by_play').all()
		: [];
	const events = /** @type {EventIdentityCoverage & { actorCategories: { rosterPlayer: number, teamActor: number, unresolvedNonRoster: number, missingActor: number } }} */ ({ totalEvents: eventRows.length, actorIds: 0, actorIdsMatchingGameRoster: 0, actorIdsInCatalogGames: 0, actorIdsInCatalogGamesMatchingRoster: 0, secondaryIds: 0, secondaryIdsMatchingGameRoster: 0, secondaryIdsInCatalogGames: 0, secondaryIdsInCatalogGamesMatchingRoster: 0, teamIds: 0, teamIdsMatchingCatalogSides: 0, actorCategories: { rosterPlayer: 0, teamActor: 0, unresolvedNonRoster: 0, missingActor: 0 } });
	for (const row of eventRows) {
		const gameId = String(row.game_id);
		const rosterIds = playerIdsByGame.get(gameId) ?? new Set();
		const sides = gameSides.get(gameId);
		if (row.player_id === null || row.player_id === undefined || !String(row.player_id).trim()) {
			events.actorCategories.missingActor++;
		} else if (rosterIds.has(String(row.player_id))) {
			events.actorCategories.rosterPlayer++;
		} else if (sides && [sides.home, sides.away].includes(String(row.player_id))) {
			events.actorCategories.teamActor++;
		} else {
			events.actorCategories.unresolvedNonRoster++;
		}
		if (row.player_id !== null && String(row.player_id).trim()) {
			events.actorIds++;
			const actorMatches = rosterIds.has(String(row.player_id));
			if (actorMatches) events.actorIdsMatchingGameRoster++;
			if (gameIds.has(gameId)) {
				events.actorIdsInCatalogGames++;
				if (actorMatches) events.actorIdsInCatalogGamesMatchingRoster++;
			}
		}
		if (row.secondary_player_id !== null && String(row.secondary_player_id).trim()) {
			events.secondaryIds++;
			const secondaryMatches = rosterIds.has(String(row.secondary_player_id));
			if (secondaryMatches) events.secondaryIdsMatchingGameRoster++;
			if (gameIds.has(gameId)) {
				events.secondaryIdsInCatalogGames++;
				if (secondaryMatches) events.secondaryIdsInCatalogGamesMatchingRoster++;
			}
		}
		if (row.team_id !== null && String(row.team_id).trim()) {
			events.teamIds++;
			if (sides && [sides.home, sides.away].includes(String(row.team_id))) events.teamIdsMatchingCatalogSides++;
		}
	}
	const pbpAndBoxScoreGames = [...pbpGameIds].filter((gameId) => playerBoxGames.has(gameId)).length;
	const stintRows = tables.has('game_stints')
		? db.prepare('SELECT game_id,home_lineup_hash,away_lineup_hash,duration_seconds,possessions,home_pts,away_pts FROM game_stints').all()
		: [];
	const stints = /** @type {StintCoverage & { failureReasons: StintFailureReasons, exclusionReasonCombinations: Record<string, number> }} */ ({ total: stintRows.length, fiveOnFive: 0, resolvedFiveOnFive: 0, positivePossessions: 0, positiveDuration: 0, lineupPossessionCandidates: 0, lineupPossessionCandidateGames: 0, validImpactStints: 0, validImpactGames: 0, zeroDurationWithPoints: 0, nonFiveWithPoints: 0, nonFiveWithPositiveDuration: 0, lineupShapeCounts: {}, invalidPoints: 0, failureReasons: { malformedLineup: 0, nonFivePlayerLineup: 0, unresolvedRoster: 0, missingCatalog: 0, missingPbp: 0, missingBox: 0, nonPositiveDuration: 0, nonPositivePossessions: 0, invalidPoints: 0 }, exclusionReasonCombinations: {} });
	const impactGames = new Set();
	const lineupPossessionCandidateGames = new Set();
	for (const row of stintRows) {
		let homeLineup;
		let awayLineup;
		try {
			homeLineup = JSON.parse(String(row.home_lineup_hash));
			awayLineup = JSON.parse(String(row.away_lineup_hash));
		} catch {
			stints.failureReasons.malformedLineup++;
			continue;
		}
		const lineupShape = `${Array.isArray(homeLineup) ? homeLineup.length : 'invalid'}v${Array.isArray(awayLineup) ? awayLineup.length : 'invalid'}`;
		stints.lineupShapeCounts[lineupShape] = (stints.lineupShapeCounts[lineupShape] || 0) + 1;
		if (!isFivePlayerLineup(homeLineup) || !isFivePlayerLineup(awayLineup)) {
			stints.failureReasons.nonFivePlayerLineup++;
			if (finiteNumber(row.home_pts) !== null && finiteNumber(row.away_pts) !== null
				&& (Number(row.home_pts) > 0 || Number(row.away_pts) > 0)) stints.nonFiveWithPoints++;
			if (finiteNumber(row.duration_seconds) !== null && Number(row.duration_seconds) > 0) stints.nonFiveWithPositiveDuration++;
			continue;
		}
		stints.fiveOnFive++;
		const sides = gameSides.get(String(row.game_id));
		const homeRoster = sides ? rosterByGameTeam.get(`${row.game_id}:${sides.home}`) : undefined;
		const awayRoster = sides ? rosterByGameTeam.get(`${row.game_id}:${sides.away}`) : undefined;
		const lineupsResolved = resolvesLineup(homeLineup, homeRoster) && resolvesLineup(awayLineup, awayRoster);
		if (!lineupsResolved) {
			stints.failureReasons.unresolvedRoster++;
			continue;
		}
		stints.resolvedFiveOnFive++;
		const duration = finiteNumber(row.duration_seconds);
		const possessions = finiteNumber(row.possessions);
		const pointsValid = finiteNumber(row.home_pts) !== null && finiteNumber(row.away_pts) !== null
			&& Number(row.home_pts) >= 0 && Number(row.away_pts) >= 0;
		if (duration !== null && duration > 0) stints.positiveDuration++;
		else {
			stints.failureReasons.nonPositiveDuration++;
			if (pointsValid && (Number(row.home_pts) > 0 || Number(row.away_pts) > 0)) stints.zeroDurationWithPoints++;
		}
		if (possessions !== null && possessions > 0) stints.positivePossessions++;
		else stints.failureReasons.nonPositivePossessions++;
		if (!pointsValid) {
			stints.invalidPoints++;
			stints.failureReasons.invalidPoints++;
		}
		const gameId = String(row.game_id);
		if (!gameIds.has(gameId)) stints.failureReasons.missingCatalog++;
		if (!pbpGameIds.has(gameId)) stints.failureReasons.missingPbp++;
		if (!playerBoxGames.has(gameId)) stints.failureReasons.missingBox++;
		// This is only a roster-resolved interval candidate. Duration is deliberately not
		// required because provider clocks can be frozen during free throws/substitutions;
		// actual possession boundaries/outcomes must still be reconstructed before RAPM.
		if (possessions !== null && possessions > 0 && pointsValid
			&& gameIds.has(gameId) && pbpGameIds.has(gameId) && playerBoxGames.has(gameId)) {
			stints.lineupPossessionCandidates++;
			lineupPossessionCandidateGames.add(gameId);
		}
		if (lineupsResolved && duration !== null && duration > 0
			&& possessions !== null && possessions > 0 && pointsValid
			&& gameIds.has(gameId) && pbpGameIds.has(gameId) && playerBoxGames.has(gameId)) {
			stints.validImpactStints++;
			impactGames.add(gameId);
		} else {
			const reasons = [];
			if (duration === null || duration <= 0) reasons.push('nonPositiveDuration');
			if (possessions === null || possessions <= 0) reasons.push('nonPositivePossessions');
			if (!pointsValid) reasons.push('invalidPoints');
			if (!gameIds.has(gameId)) reasons.push('missingCatalog');
			if (!pbpGameIds.has(gameId)) reasons.push('missingPbp');
			if (!playerBoxGames.has(gameId)) reasons.push('missingBox');
			const combination = reasons.sort().join('+');
			stints.exclusionReasonCombinations[combination] = (stints.exclusionReasonCombinations[combination] || 0) + 1;
		}
	}
	stints.validImpactGames = impactGames.size;
	stints.lineupPossessionCandidateGames = lineupPossessionCandidateGames.size;
	const pbpAndCatalogGames = [...pbpGameIds].filter((gameId) => gameIds.has(gameId)).length;
	return {
		league, database, player, seasons: [...seasonCoverage.values()], events, stints,
		games: games.length,
		teamGameStats: teamRows.length,
		pbpGames: pbpGameIds.size,
		pbpAndCatalogGames,
		pbpAndBoxScoreGames,
	};
}

/**
 * Audits every configured league database in a source directory.
 * @param {string} sourceDirectory - Directory containing per-league SQLite files.
 * @returns {LeagueAudit[]} Read-only audit reports.
 */
export function auditDirectory(sourceDirectory) {
	return Object.entries(LEAGUE_DATABASES).map(([league, file]) => {
		const databasePath = path.resolve(sourceDirectory, file);
		if (!fs.existsSync(databasePath)) throw new Error(`Missing ${league} source database: ${databasePath}`);
		const db = new DatabaseSync(databasePath, { readOnly: true });
		try {
			return auditDatabase(db, league, file);
		} finally {
			db.close();
		}
	});
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const sourceDirectory = path.resolve(process.argv[2] || 'data/SQL');
	console.log(JSON.stringify({ auditVersion: 'player-feature-readiness-v1', generatedAt: new Date().toISOString(), sourceDirectory, leagues: auditDirectory(sourceDirectory) }, null, 2));
}
