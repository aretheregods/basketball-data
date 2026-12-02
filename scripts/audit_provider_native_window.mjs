#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * @description Measures whether a league has a provider-native rating series that can support a
 * season window. The question is coverage, not formula: a rolling 5-game window is only usable at
 * the start of a season if each team's opener already carries a provider row, and a league-level
 * season window needs more than one completed season at that coverage. The audit is league-agnostic
 * and reads the same `provider_metrics` slot every league uses, reporting a league with no such slot
 * instead of skipping it.
 */

/** Rolling window length used by the analysis series. */
export const PROVIDER_NATIVE_WINDOW = 5;

/** Coverage threshold the project uses for an accepted league-season. */
export const ACCEPTED_COVERAGE = 0.95;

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
 * @description Identifies which provider vocabulary a stored rating record uses.
 * @param {Record<string, unknown>} record - Parsed `provider_metrics` value.
 * @returns {string} Vocabulary label.
 */
export function detectVocabulary(record) {
	if ('off_rating' in record || 'possessions' in record) return 'nba_stats_v3';
	if ('offRtg' in record || 'poss' in record) return 'bleague_official_boxscore';
	return 'unrecognized';
}

/**
 * @description Summarizes provider-native rating coverage by season for one league database.
 * @param {DatabaseSync} db - League database.
 * @returns {{supported: boolean, reason: string, seasons: Array<{season: string,
 *   completedGames: number, teamRows: number, teams: number, teamRowsWithMetrics: number,
 *   coverage: number, seasonOpeners: number, seasonOpenersWithMetrics: number,
 *   firstFiveTeamRows: number, firstFiveWithMetrics: number, vocabulary: string | null,
 *   windowReady: boolean}>} | null} Report, or null when the catalog lacks the required tables.
 */
export function summarizeProviderWindow(db) {
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)));
	if (!tables.has('games') || !tables.has('team_game_stats')) return null;
	const teamColumns = new Set(db.prepare('PRAGMA table_info(team_game_stats)').all().map((row) => String(row.name)));
	if (!teamColumns.has('provider_metrics')) {
		return { supported: false, reason: 'the league team rows carry no provider_metrics slot', seasons: [] };
	}
	const gameColumns = new Set(db.prepare('PRAGMA table_info(games)').all().map((row) => String(row.name)));
	const stateFilter = gameColumns.has('game_state') ? "AND g.game_state = 'final'" : '';
	const seasons = db.prepare(`
		WITH team_rows AS (
			SELECT t.game_id, t.team_id, t.season, t.provider_metrics, g.game_date,
				ROW_NUMBER() OVER (PARTITION BY t.team_id, t.season ORDER BY g.game_date, t.game_id) AS position
			FROM team_game_stats t
			JOIN games g ON g.id = t.game_id
			WHERE g.game_date IS NOT NULL ${stateFilter}
		)
		SELECT season,
			COUNT(DISTINCT game_id) AS completedGames,
			COUNT(*) AS teamRows,
			COUNT(DISTINCT team_id) AS teams,
			SUM(provider_metrics IS NOT NULL AND provider_metrics NOT IN ('', 'null', '{}')) AS withMetrics,
			SUM(position = 1) AS seasonOpeners,
			SUM(position = 1 AND provider_metrics IS NOT NULL) AS seasonOpenersWithMetrics,
			SUM(position <= ?) AS firstFiveTeamRows,
			SUM(position <= ? AND provider_metrics IS NOT NULL) AS firstFiveWithMetrics
		FROM team_rows GROUP BY season ORDER BY season`).all(PROVIDER_NATIVE_WINDOW, PROVIDER_NATIVE_WINDOW);
	const sample = db.prepare("SELECT provider_metrics FROM team_game_stats WHERE provider_metrics IS NOT NULL AND provider_metrics NOT IN ('', 'null', '{}') LIMIT 1").get();
	let vocabulary = null;
	if (sample) {
		try {
			vocabulary = detectVocabulary(JSON.parse(String(sample.provider_metrics)));
		} catch {
			vocabulary = 'unparseable';
		}
	}
	const rows = seasons.map((row) => {
		const teamRows = Number(row.teamRows);
		const withMetrics = Number(row.withMetrics);
		const coverage = teamRows > 0 ? Number((withMetrics / teamRows).toFixed(4)) : 0;
		const seasonOpeners = Number(row.seasonOpeners);
		const seasonOpenersWithMetrics = Number(row.seasonOpenersWithMetrics);
		return {
			season: String(row.season),
			// Counted from the team rows rather than `games.season_id`, because leagues label that
			// column in their own vocabulary (the WNBA uses `WNBA2026`) while the team row's
			// `season` is the canonical value the window partitions on.
			completedGames: Number(row.completedGames),
			teamRows,
			teams: Number(row.teams),
			teamRowsWithMetrics: withMetrics,
			coverage,
			seasonOpeners,
			seasonOpenersWithMetrics,
			firstFiveTeamRows: Number(row.firstFiveTeamRows),
			firstFiveWithMetrics: Number(row.firstFiveWithMetrics),
			windowReady: coverage >= ACCEPTED_COVERAGE && seasonOpeners > 0 && seasonOpenersWithMetrics === seasonOpeners,
		};
	});
	const readySeasons = rows.filter((row) => row.windowReady);
	const supported = readySeasons.length >= 2;
	return {
		supported,
		reason: supported
			? `${readySeasons.length} completed seasons carry a provider row for every team's season opener at ${Math.round(ACCEPTED_COVERAGE * 100)}%+ coverage`
			: rows.length === 0
				? 'no completed game with a team row is present'
				: `${readySeasons.length} season(s) meet ${Math.round(ACCEPTED_COVERAGE * 100)}% coverage with every season opener populated; a league-level multi-season window needs at least 2`,
		seasons: rows,
	};
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const onlyLeagues = (arg('league') || '').split(',').map((value) => value.trim()).filter(Boolean);
	const reports = [];
	for (const file of (await fs.readdir(path.join(root, 'data/SQL'))).sort()) {
		if (!file.endsWith('.sqlite') || file.includes('_TEST')) continue;
		const league = file.replace(/\.sqlite$/, '');
		if (onlyLeagues.length > 0 && !onlyLeagues.includes(league)) continue;
		const db = new DatabaseSync(path.join(root, 'data/SQL', file));
		try {
			const summary = summarizeProviderWindow(db);
			reports.push({ league, ...(summary ?? { supported: false, reason: 'no games/team_game_stats tables', seasons: [] }) });
		} finally {
			db.close();
		}
	}
	const windowSupported = reports.filter((report) => report.supported).map((report) => report.league);
	const output = {
		auditVersion: 'provider-native-window-coverage-v1',
		generatedAt: new Date().toISOString(),
		windowLength: PROVIDER_NATIVE_WINDOW,
		acceptedCoverage: ACCEPTED_COVERAGE,
		windowSupported,
		leaguesExamined: reports.length,
		interpretation: 'Coverage only. A supported window is still a separate provider series and is not a model input or a validated predictor.',
		reports,
	};
	const serialized = JSON.stringify(output, null, 2);
	console.log(serialized);
	const reportArg = arg('report');
	if (reportArg) {
		const reportPath = path.resolve(root, reportArg);
		await fs.mkdir(path.dirname(reportPath), { recursive: true });
		await fs.writeFile(reportPath, serialized, { flag: 'wx' });
	}
}
