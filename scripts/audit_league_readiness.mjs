#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * @description Measures, for every supported league, what analysis work the local catalog can
 * already support and what it is missing.
 *
 * This is deliberately a breadth audit, not a formula audit: it answers "which league can train a
 * box-score model, which has a provider rating series, which has completed play-by-play" from the
 * rows that are actually stored. It never infers a missing game, never fills a null, and never
 * treats an empty catalog file as an unsupported league.
 */

/** The nine supported leagues and the canonical database each one writes. */
export const SUPPORTED_LEAGUES = [
	{ code: 'nba', database: 'NBA.sqlite' },
	{ code: 'wnba', database: 'WNBA.sqlite' },
	{ code: 'euroleague', database: 'EUROLEAGUE.sqlite' },
	{ code: 'eurocup', database: 'EUROCUP.sqlite' },
	{ code: 'bnxt', database: 'BNXT.sqlite' },
	// Korisliiga is the league's real name, so the catalog is `KORISLIIGA.sqlite`. Older
	// captures wrote `FINNISH_` prefixes (one with the middle syllables transposed); the
	// Python resolver maps those to the canonical stem and must not be bypassed here.
	{ code: 'korisliiga', database: 'KORISLIIGA.sqlite' },
	{ code: 'bleague', database: 'BLEAGUE.sqlite' },
	{ code: 'cba', database: 'CBA.sqlite' },
	{ code: 'nbl', database: 'NBL.sqlite' },
];

/** Minimum completed games before a league-season is treated as having a usable sample. */
export const MINIMUM_SEASON_GAMES = 10;

/**
 * Share of a season's completed games that must carry a team row on both sides.
 * This is the project-wide 95% acceptance rule (§4 of the checkpoint), applied here so that one
 * unpaired final does not hide a whole season while a genuinely broken one still fails.
 */
export const MINIMUM_TEAM_ROW_COVERAGE = 0.95;

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
/**
 * @description Reads a `--name=value` argument.
 * @param {string} name - Argument name without dashes.
 * @returns {string | undefined} Argument value when present.
 */
function arg(name) {
	const prefix = `--${name}=`;
	return args.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

/**
 * @description Lists a table's columns, or an empty set when the table does not exist.
 * @param {DatabaseSync} db - League database.
 * @param {string} table - Table name.
 * @returns {Set<string>} Column names.
 */
function columnsOf(db, table) {
	const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
	if (!exists) return new Set();
	return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)));
}

/**
 * @description Counts rows in a table that may not exist.
 * @param {DatabaseSync} db - League database.
 * @param {string} table - Table name.
 * @param {string} [where] - Optional filter.
 * @returns {number} Row count.
 */
function countRows(db, table, where = '') {
	if (columnsOf(db, table).size === 0) return 0;
	return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`).get()?.n ?? 0);
}

/**
 * @description Summarizes one league database.
 * @param {string} databasePath - Absolute database path.
 * @param {string} today - ISO date used to distinguish a stale schedule row from a future one.
 * @returns {Object} League summary.
 */
export function summarizeLeague(databasePath, today) {
	const db = new DatabaseSync(databasePath);
	try {
		const gameColumns = columnsOf(db, 'games');
		const teamColumns = columnsOf(db, 'team_game_stats');
		const playerColumns = columnsOf(db, 'player_game_stats');
		const pbpColumns = columnsOf(db, 'game_play_by_play');
		const stintColumns = columnsOf(db, 'game_stints');
		if (gameColumns.size === 0) {
			return {
				emptyCatalog: true,
				reason: 'the database has no games table',
				games: 0,
				seasons: [],
				provider: { teamRows: 0, rowsWithMetrics: 0, seasonsWithMetrics: 0 },
				playByPlay: { games: 0, events: 0, stints: 0, finalGamesWithEvents: 0 },
				readiness: { boxModel: false, providerSeries: false, playByPlay: false },
			};
		}

		const hasState = gameColumns.has('game_state');
		const hasScores = gameColumns.has('home_score') && gameColumns.has('away_score');
		const finalFilter = hasState ? "g.game_state = 'final'" : '1 = 1';
		const scoredFilter = `${finalFilter} AND g.home_score IS NOT NULL AND g.away_score IS NOT NULL`;

		const seasons = db.prepare(`
			SELECT g.season_id AS season,
				COUNT(*) AS games,
				SUM(CASE WHEN ${finalFilter} THEN 1 ELSE 0 END) AS finalGames,
				SUM(CASE WHEN ${scoredFilter} THEN 1 ELSE 0 END) AS finalGamesWithScores,
				SUM(CASE WHEN ${finalFilter} AND g.home_score IS NULL THEN 1 ELSE 0 END) AS finalGamesMissingScores,
				SUM(CASE WHEN ${hasState ? "g.game_state = 'scheduled'" : '0'} AND g.game_date < ? THEN 1 ELSE 0 END) AS staleScheduled,
				MIN(g.game_date) AS firstDate,
				MAX(g.game_date) AS lastDate
			FROM games g
			GROUP BY g.season_id
			ORDER BY g.season_id
		`).all(today).map((row) => {
			const season = String(row.season);
			// Team and player rows are joined to the game instead of filtered on their own
			// `season` value, because leagues label that column in their own vocabulary (the
			// WNBA's `games.season_id` is `WNBA2026` while its team rows say `2026`).
			const teamRows = teamColumns.size === 0
				? { teamRows: 0, rowsWithPoints: 0, teams: 0, gamesPerTeam: 0, finalsWithBothTeamRows: 0 }
				: readSeasonTeamRows(db, season, teamColumns, finalFilter);
			const providerRows = teamColumns.has('provider_metrics')
				? Number(db.prepare(`
					SELECT COUNT(*) AS n FROM team_game_stats t JOIN games g ON g.id = t.game_id
					WHERE g.season_id = ? AND t.provider_metrics IS NOT NULL AND t.provider_metrics NOT IN ('', 'null', '{}')
				`).get(season)?.n ?? 0)
				: 0;
			const playerRows = playerColumns.size === 0
				? { playerRows: 0, playerRowsWithMinutes: 0 }
				: readSeasonPlayerRows(db, season, playerColumns);
			return {
				season,
				games: Number(row.games),
				finalGames: Number(row.finalGames),
				finalGamesWithScores: Number(row.finalGamesWithScores),
				finalGamesMissingScores: Number(row.finalGamesMissingScores),
				staleScheduled: Number(row.staleScheduled),
				firstDate: row.firstDate,
				lastDate: row.lastDate,
				...teamRows,
				providerRows,
				...playerRows,
			};
		});

		const finalGames = seasons.reduce((total, season) => total + season.finalGames, 0);
		const providerRows = seasons.reduce((total, season) => total + season.providerRows, 0);
		const seasonsWithMetrics = seasons.filter((season) => season.providerRows > 0).length;

		let playByPlay = { games: 0, events: 0, stints: 0, finalGamesWithEvents: 0 };
		if (pbpColumns.size > 0 && gameColumns.has('id')) {
			const events = countRows(db, 'game_play_by_play');
			const games = pbpColumns.has('game_id')
				? Number(db.prepare('SELECT COUNT(DISTINCT game_id) AS n FROM game_play_by_play').get()?.n ?? 0)
				: 0;
			const finalGamesWithEvents = pbpColumns.has('game_id')
				? Number(db.prepare(`
					SELECT COUNT(DISTINCT p.game_id) AS n FROM game_play_by_play p
					JOIN games g ON g.id = p.game_id WHERE ${finalFilter}
				`).get()?.n ?? 0)
				: 0;
			const stints = countRows(db, 'game_stints');
			playByPlay = { games, events, stints, finalGamesWithEvents };
		}

		const usableSeasons = seasons.filter(
			(season) =>
				season.finalGames >= MINIMUM_SEASON_GAMES
				&& season.finalsWithBothTeamRows >= season.finalGames * MINIMUM_TEAM_ROW_COVERAGE,
		);
		return {
			emptyCatalog: false,
			games: seasons.reduce((total, season) => total + season.games, 0),
			seasons,
			provider: {
				teamRows: seasons.reduce((total, season) => total + season.teamRows, 0),
				rowsWithMetrics: providerRows,
				seasonsWithMetrics,
			},
			playByPlay,
			readiness: {
				// Two completed seasons with a paired team row on at least 95% of finals is the
				// minimum the chronological harness needs; it is a data statement, not an accuracy claim.
				boxModel: usableSeasons.length >= 2,
				providerSeries: seasonsWithMetrics >= 2,
				playByPlay: finalGames > 0 && playByPlay.finalGamesWithEvents >= finalGames * 0.95,
			},
			usableSeasons: usableSeasons.length,
			finalGames,
		};
	} finally {
		db.close();
	}
}

/**
 * @description Reads team-row coverage for one season.
 * @param {DatabaseSync} db - League database.
 * @param {string} season - Canonical team-row season value.
 * @param {Set<string>} columns - `team_game_stats` columns.
 * @param {string} [finalFilter] - SQL predicate selecting completed games.
 * @returns {{teamRows: number, rowsWithPoints: number, teams: number, gamesPerTeam: number, finalsWithBothTeamRows: number}} Coverage.
 */
function readSeasonTeamRows(db, season, columns, finalFilter = "g.game_state = 'final'") {
	const pointsColumn = columns.has('pts') ? 't.pts' : null;
	const row = db.prepare(`
		SELECT COUNT(*) AS teamRows,
			${pointsColumn ? `SUM(${pointsColumn} IS NOT NULL) AS rowsWithPoints` : '0 AS rowsWithPoints'},
			COUNT(DISTINCT t.team_id) AS teams
		FROM team_game_stats t JOIN games g ON g.id = t.game_id WHERE g.season_id = ?
	`).get(season);
	const teamRows = Number(row?.teamRows ?? 0);
	const teams = Number(row?.teams ?? 0);
	// A completed game with only one team row (or none) cannot enter the chronological harness;
	// counting the paired finals makes that loss visible instead of hiding it inside a ratio.
	const paired = db.prepare(`
		SELECT COUNT(*) AS n FROM games g
		WHERE g.season_id = ? AND ${finalFilter}
			AND (SELECT COUNT(*) FROM team_game_stats t WHERE t.game_id = g.id) >= 2
	`).get(season);
	return {
		teamRows,
		rowsWithPoints: Number(row?.rowsWithPoints ?? 0),
		teams,
		gamesPerTeam: teams > 0 ? Number((teamRows / teams).toFixed(2)) : 0,
		finalsWithBothTeamRows: Number(paired?.n ?? 0),
	};
}

/**
 * @description Reads player-row coverage for one season.
 * @param {DatabaseSync} db - League database.
 * @param {string} season - Canonical player-row season value.
 * @param {Set<string>} columns - `player_game_stats` columns.
 * @returns {{playerRows: number, playerRowsWithMinutes: number}} Coverage.
 */
function readSeasonPlayerRows(db, season, columns) {
	const minutesColumn = columns.has('minutes_played') ? 'p.minutes_played' : null;
	const row = db.prepare(`
		SELECT COUNT(*) AS playerRows,
			${minutesColumn ? `SUM(${minutesColumn} IS NOT NULL) AS playerRowsWithMinutes` : '0 AS playerRowsWithMinutes'}
		FROM player_game_stats p JOIN games g ON g.id = p.game_id WHERE g.season_id = ?
	`).get(season);
	return {
		playerRows: Number(row?.playerRows ?? 0),
		playerRowsWithMinutes: Number(row?.playerRowsWithMinutes ?? 0),
	};
}

/**
 * @description Builds the all-league report.
 * @param {string} [rootDir] - Directory containing `data/SQL`.
 * @param {string} [today] - ISO date used for stale-schedule detection.
 * @returns {Object[]} One summary per league, in registry order.
 */
export function summarizeAllLeagues(rootDir = root, today = new Date().toISOString().slice(0, 10)) {
	return SUPPORTED_LEAGUES.map(({ code, database }) =>
		({
			league: code,
			database,
			...(summarizeLeague(path.join(rootDir, 'data/SQL', database), today)),
		}));
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const reports = summarizeAllLeagues();
	const output = {
		auditVersion: 'league-analysis-readiness-v1',
		generatedAt: new Date().toISOString(),
		today: new Date().toISOString().slice(0, 10),
		minimumSeasonGames: MINIMUM_SEASON_GAMES,
		interpretation: 'Breadth only. A true boxModel flag means two completed seasons with two team rows per game exist; it is not a predictive-accuracy claim. providerSeries means two or more seasons carry provider metrics.',
		leagues: reports,
	};
	const serialized = JSON.stringify(output, null, 2);
	console.log(serialized);
	const reportArg = arg('report');
	if (reportArg) {
		// Resolved against the caller's working directory, not this repository's root: a
		// root-relative path used to land a second copy under basketball-data/docs/ while the
		// caller kept reading the stale one.
		const reportPath = path.resolve(process.cwd(), reportArg);
		await fs.mkdir(path.dirname(reportPath), { recursive: true });
		try {
			await fs.writeFile(reportPath, serialized, { flag: 'wx' });
		} catch (error) {
			if (error && error.code === 'EEXIST') {
				// Artifacts are immutable evidence, so an existing report is never overwritten; the
				// message has to say which file and what to do, or a stale report reads as no change.
				console.error(`report already exists, delete it to regenerate: ${reportPath}`);
				process.exitCode = 1;
			} else {
				throw error;
			}
		}
	}
}
