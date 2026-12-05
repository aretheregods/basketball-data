/**
 * @file audit_nba_provider_possessions.mjs
 * @description Compares the NBA stint possession formula with the provider's own
 * possession count from the official advanced box score.
 *
 * The PBP transformer counts a stint's possessions as
 * `FGA + 0.44 * FTA - OREB + TOV`, and RAPM uses that estimate as its
 * exposure. `nba.cloud`'s `boxscoreadvanced` payload publishes a possession
 * count for each team and for every player, so the estimate can be measured
 * against the provider instead of asserted. This audit reads both and reports
 * the difference; it never writes to a catalog.
 *
 * Usage:
 *   node scripts/audit_nba_provider_possessions.mjs \
 *     [--database data/SQL/NBA.sqlite] \
 *     [--raw data/raw/nba/provider-native] \
 *     [--out docs/analysis-audits/nba-provider-possession-validation.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_DATABASE = 'data/SQL/NBA.sqlite';
const DEFAULT_RAW = 'data/raw/nba/provider-native';

/**
 * @description Parses `--name=value` pairs from the command line.
 * @param {string[]} argv - `process.argv.slice(2)`.
 * @returns {Record<string, string>} Flag values by name.
 */
function parseFlags(argv) {
	/** @type {Record<string, string>} */
	const flags = {};
	for (const arg of argv) {
		const match = arg.match(/^--([^=]+)=(.*)$/);
		if (match) flags[match[1]] = match[2];
	}
	return flags;
}

/**
 * @description Counts the rebound type from a provider rebound description.
 * The feed writes `(Off:x Def:y)` cumulative totals per player, so a rise in
 * the offensive counter identifies an offensive rebound and a rise in the
 * defensive counter identifies a defensive one.
 * @param {string} description - Event description (e.g. 'LaRavia REBOUND (Off:1 Def:0)').
 * @returns {{offensive: number, defensive: number}|null} Parsed counters.
 */
function reboundCounters(description) {
	const match = String(description || '').match(/Off:\s*(\d+)\s*Def:\s*(\d+)/i);
	if (!match) return null;
	return { offensive: Number(match[1]), defensive: Number(match[2]) };
}

/**
 * @description Loads the provider's team possessions from every advanced box
 * score capture. Files that do not carry both teams' counts are skipped and
 * counted as unavailable rather than treated as zero.
 * @param {string} rawRoot - Directory of provider-native JSON files.
 * @returns {Promise<Map<string, {home: number, away: number}>>} Possessions by game id.
 */
async function loadProviderPossessions(rawRoot) {
	/** @type {Map<string, {home: number, away: number}>} */
	const byGame = new Map();
	let available = 0;
	let unavailable = 0;
	const files = (await fs.readdir(rawRoot)).filter((name) => name.endsWith('.json'));
	for (const name of files) {
		let payload;
		try {
			payload = JSON.parse(await fs.readFile(path.join(rawRoot, name), 'utf8'));
		} catch {
			unavailable += 1;
			continue;
		}
		const box = payload?.boxScoreAdvanced;
		const home = box?.homeTeam?.statistics?.possessions;
		const away = box?.awayTeam?.statistics?.possessions;
		if (!Number.isFinite(Number(home)) || !Number.isFinite(Number(away))) {
			unavailable += 1;
			continue;
		}
		byGame.set(String(box.gameId), { home: Number(home), away: Number(away) });
		available += 1;
	}
	return Object.assign(byGame, { available, unavailable });
}

/**
 * @description Computes each team's formula possessions from the catalog's PBP
 * rows, using the transformer's own definition.
 * @param {DatabaseSync} db - Read-only catalog connection.
 * @returns {Map<string, {home: number, away: number}>} Formula possessions by game id.
 */
function loadFormulaPossessions(db) {
	const games = db.prepare('SELECT id, home_team_id, away_team_id FROM games').all();
	const rows = db.prepare(
		'SELECT game_id, team_id, player_id, event_type, description FROM game_play_by_play '
		+ 'WHERE team_id IS NOT NULL ORDER BY game_id, period, seconds_remaining DESC, event_id'
	).all();
	/** @type {Map<string, {home_team_id: string, away_team_id: string}>} */
	const teamIds = new Map();
	for (const game of games) {
		teamIds.set(String(game.id), {
			home_team_id: String(game.home_team_id),
			away_team_id: String(game.away_team_id),
		});
	}
	/** @type {Map<string, {fga: number, fta: number, oreb: number, tov: number, home_fga: number, home_fta: number, home_oreb: number, home_tov: number, away_fga: number, away_fta: number, away_oreb: number, away_tov: number}>} */
	const totals = new Map();
	/** @type {Map<string, {offensive: number, defensive: number}>} */
	const lastCounters = new Map();
	for (const row of rows) {
		const gameId = String(row.game_id);
		const teams = teamIds.get(gameId);
		if (!teams) continue;
		if (!totals.has(gameId)) {
			totals.set(gameId, {
				fga: 0, fta: 0, oreb: 0, tov: 0,
				home_fga: 0, home_fta: 0, home_oreb: 0, home_tov: 0,
				away_fga: 0, away_fta: 0, away_oreb: 0, away_tov: 0,
			});
		}
		const game = totals.get(gameId);
		if (!game) continue;
		const type = String(Number(row.event_type));
		const side = String(row.team_id) === teams.home_team_id
			? 'home'
			: String(row.team_id) === teams.away_team_id ? 'away' : null;
		if (!side) continue;
		/** @type {'fga'|'fta'|'oreb'|'tov'|null} */
		let kind = null;
		if (type === '1' || type === '2') kind = 'fga';
		else if (type === '3') kind = 'fta';
		else if (type === '5') kind = 'tov';
		else if (type === '4') {
			const counters = reboundCounters(row.description);
			if (counters && row.player_id) {
				const key = `${gameId}:${row.player_id}`;
				const previous = lastCounters.get(key);
				const increased = previous
					? counters.offensive > previous.offensive && counters.defensive === previous.defensive
					: counters.offensive > 0 && counters.defensive === 0;
				lastCounters.set(key, counters);
				if (increased) kind = 'oreb';
			}
		}
		if (!kind) continue;
		game[kind] += 1;
		game[`${side}_${kind}`] += 1;
	}
	/** @type {Map<string, {home: number, away: number}>} */
	const formula = new Map();
	for (const [gameId, game] of totals) {
		const home = game.home_fga + 0.44 * game.home_fta - game.home_oreb + game.home_tov;
		const away = game.away_fga + 0.44 * game.away_fta - game.away_oreb + game.away_tov;
		formula.set(gameId, { home: Math.round(home * 10) / 10, away: Math.round(away * 10) / 10 });
	}
	return formula;
}

/**
 * @description Summarises the paired differences for one side.
 * @param {number[]} differences - Formula minus provider possessions.
 * @returns {{count: number, meanBias: number, mae: number, rmse: number, within1: number, within2: number, within3: number}} Summary.
 */
function summarise(differences) {
	const count = differences.length;
	if (!count) {
		return { count: 0, meanBias: 0, mae: 0, rmse: 0, within1: 0, within2: 0, within3: 0 };
	}
	const bias = differences.reduce((sum, value) => sum + value, 0) / count;
	const absolute = differences.reduce((sum, value) => sum + Math.abs(value), 0) / count;
	const squared = differences.reduce((sum, value) => sum + value * value, 0) / count;
	return {
		count,
		meanBias: Math.round(bias * 1000) / 1000,
		mae: Math.round(absolute * 1000) / 1000,
		rmse: Math.round(Math.sqrt(squared) * 1000) / 1000,
		within1: differences.filter((value) => Math.abs(value) <= 1).length,
		within2: differences.filter((value) => Math.abs(value) <= 2).length,
		within3: differences.filter((value) => Math.abs(value) <= 3).length,
	};
}

/**
 * @description Runs the audit and optionally writes its JSON report.
 * @returns {Promise<number>} Process exit code.
 */
async function main() {
	const flags = parseFlags(process.argv.slice(2));
	const database = flags.database || DEFAULT_DATABASE;
	const rawRoot = flags.raw || DEFAULT_RAW;
	const db = new DatabaseSync(path.resolve(database), { readOnly: true });
	const seasons = db.prepare('SELECT id, season_id FROM games').all();
	const seasonByGame = new Map(seasons.map((game) => [String(game.id), String(game.season_id)]));
	const provider = await loadProviderPossessions(rawRoot);
	const formula = loadFormulaPossessions(db);
	db.close();

	/** @type {Array<{gameId: string, season: string, homeProvider: number, awayProvider: number, homeFormula: number, awayFormula: number, homeDiff: number, awayDiff: number}>} */
	const paired = [];
	for (const [gameId, providerPossessions] of provider) {
		const formulaPossessions = formula.get(gameId);
		if (!formulaPossessions) continue;
		paired.push({
			gameId,
			season: seasonByGame.get(gameId) || 'unknown',
			homeProvider: providerPossessions.home,
			awayProvider: providerPossessions.away,
			homeFormula: formulaPossessions.home,
			awayFormula: formulaPossessions.away,
			homeDiff: Math.round((formulaPossessions.home - providerPossessions.home) * 1000) / 1000,
			awayDiff: Math.round((formulaPossessions.away - providerPossessions.away) * 1000) / 1000,
		});
	}

	const homeDiffs = paired.map((game) => game.homeDiff);
	const awayDiffs = paired.map((game) => game.awayDiff);
	const allDiffs = [...homeDiffs, ...awayDiffs];
	const outliers = [...paired]
		.sort((a, b) => Math.max(Math.abs(b.homeDiff), Math.abs(b.awayDiff))
			- Math.max(Math.abs(a.homeDiff), Math.abs(a.awayDiff)))
		.slice(0, 10);

	/** @type {Array<{season: string, home: number, away: number, combined: number}>} */
	const bySeason = [];
	for (const season of [...new Set(paired.map((game) => game.season))].sort()) {
		const games = paired.filter((game) => game.season === season);
		bySeason.push({
			season,
			home: summarise(games.map((game) => game.homeDiff)).mae,
			away: summarise(games.map((game) => game.awayDiff)).mae,
			combined: summarise(games.flatMap((game) => [game.homeDiff, game.awayDiff])).mae,
		});
	}

	const report = {
		specVersion: 1,
		generatedAt: new Date().toISOString(),
		database,
		providerRoot: rawRoot,
		providerFiles: { available: provider.available, unavailable: provider.unavailable },
		pairedGames: paired.length,
		formula: 'FGA + 0.44 * FTA - OREB + TOV, per team, from the catalog PBP rows',
		provider: 'boxscoreadvanced team possessions (nba.cloud)',
		providersSkipped: provider.available - paired.length,
		home: summarise(homeDiffs),
		away: summarise(awayDiffs),
		combined: summarise(allDiffs),
		bySeason,
		outliers,
	};

	const summary = {
		pairedGames: report.pairedGames,
		providerFiles: report.providerFiles,
		combined: report.combined,
		home: report.home,
		away: report.away,
	};
	console.log(JSON.stringify(summary, null, 2));
	if (flags.out) {
		await fs.mkdir(path.dirname(flags.out), { recursive: true });
		await fs.writeFile(flags.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
		console.log(`Report written to ${flags.out}`);
	}
	return 0;
}

process.exitCode = await main();
