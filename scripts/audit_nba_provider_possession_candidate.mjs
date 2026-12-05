/**
 * @file audit_nba_provider_possession_candidate.mjs
 * @description Compares the event-sequence NBA possession candidate with the
 * provider's own possession count from the official advanced box score.
 *
 * `src/utils/possession_reconciliation.mjs` reconstructs possession boundaries
 * from the canonical PBP event sequence and calls the count a diagnostic
 * candidate. Its only reference so far has been the box formula
 * `FGA + 0.44 * FTA - OREB + TOV`, which is an estimate of the same quantity
 * and therefore cannot validate it. `nba.cloud`'s `boxscoreadvanced` payload
 * publishes the provider's own possession count per team, so the candidate can
 * be scored against a number that was not built from this formula.
 *
 * The same script also scores the box formula on those identical games, so the
 * two numbers are comparable, and it lists the candidate's unresolved games and
 * reasons. It is read-only: no catalog row is written.
 *
 * Usage:
 *   node scripts/audit_nba_provider_possession_candidate.mjs \
 *     [--database=data/SQL/NBA.sqlite] \
 *     [--raw=data/raw/nba/provider-native] \
 *     [--out=../docs/analysis-audits/nba-provider-possession-candidate.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';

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
 * @description Summarises paired differences for one side.
 * @param {number[]} differences - Candidate minus provider possessions.
 * @returns {{count: number, meanBias: number, mae: number, rmse: number, within1: number, within2: number, within3: number, maxAbsolute: number}} Summary.
 */
export function summarise(differences) {
	const count = differences.length;
	if (!count) {
		return { count: 0, meanBias: 0, mae: 0, rmse: 0, within1: 0, within2: 0, within3: 0, maxAbsolute: 0 };
	}
	const bias = differences.reduce((sum, value) => sum + value, 0) / count;
	const absolute = differences.reduce((sum, value) => sum + Math.abs(value), 0) / count;
	const squared = differences.reduce((sum, value) => sum + value * value, 0) / count;
	const round = (value) => Math.round(value * 1000) / 1000;
	return {
		count,
		meanBias: round(bias),
		mae: round(absolute),
		rmse: round(Math.sqrt(squared)),
		within1: differences.filter((value) => Math.abs(value) <= 1).length,
		within2: differences.filter((value) => Math.abs(value) <= 2).length,
		within3: differences.filter((value) => Math.abs(value) <= 3).length,
		maxAbsolute: round(Math.max(...differences.map((value) => Math.abs(value)))),
	};
}

/**
 * @description Estimates one team's possessions from its box-score counts with
 * the documented formula. This is the estimate the candidate is meant to replace,
 * so it is scored on the same games rather than quoted from another artifact.
 * @param {{fga?: number|null, oreb?: number|null, tov?: number|null, fta?: number|null}} row - Team box row.
 * @returns {number|null} Estimated possessions, or null when the row cannot be scored.
 */
export function estimateTeamBoxPossessions(row) {
	const values = [row.fga, row.oreb, row.tov, row.fta].map((value) => (value == null ? null : Number(value)));
	if (values.some((value) => value === null || !Number.isFinite(value))) return null;
	const [fga, oreb, tov, fta] = /** @type {number[]} */ (values);
	return fga - oreb + tov + 0.44 * fta;
}

/**
 * @description Loads the provider's team possessions from every advanced box
 * capture. Captures that do not carry both teams' counts are counted as
 * unavailable rather than treated as zero.
 * @param {string} rawRoot - Directory of provider-native JSON files.
 * @returns {Promise<{byGame: Map<string, {home: number, away: number}>, available: number, unavailable: number}>} Provider possessions.
 */
export async function loadProviderPossessions(rawRoot) {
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
	return { byGame, available, unavailable };
}

/**
 * @description Reads one game's canonical events in provider order.
 * @param {DatabaseSync} db - Read-only catalog connection.
 * @param {string} gameId - Catalog game id.
 * @returns {Array<Record<string, unknown>>} Events ordered by period then clock.
 */
function loadGameEvents(db, gameId) {
	return db.prepare(
		'SELECT period, clock, event_type, sub_type, team_id, player_id, description, '
		+ 'home_score, away_score, shot_result FROM game_play_by_play WHERE game_id=? '
		+ 'ORDER BY period, seconds_remaining DESC, CAST(event_id AS INTEGER)',
	).all(gameId);
}

/**
 * @description Scores the event candidate and the box formula against the
 * provider's own possession count on every game that has both a PBP feed and a
 * provider advanced box capture.
 * @param {{databasePath: string, rawRoot: string}} options - Paths to read.
 * @returns {Promise<Record<string, unknown>>} Audit report.
 */
export async function compareNbaCandidateWithProvider({ databasePath, rawRoot }) {
	const db = new DatabaseSync(path.resolve(databasePath), { readOnly: true });
	try {
		const provider = await loadProviderPossessions(path.resolve(rawRoot));
		const catalogGames = db.prepare(
			'SELECT DISTINCT game_id FROM game_play_by_play ORDER BY game_id',
		).all().map((row) => String(row.game_id));
		const gameRows = new Map(db.prepare(
			'SELECT id, season_id, home_team_id, away_team_id FROM games',
		).all().map((row) => [String(row.id), row]));

		/** @type {Map<string, number>} */
		const unresolvedReasonGames = new Map();
		/** @type {Map<string, number>} */
		const unresolvedReasonEvents = new Map();
		/** @type {Map<string, {home: number, away: number, unresolved: number, reasons: string[]}>} */
		const candidate = new Map();
		for (const gameId of catalogGames) {
			const game = gameRows.get(gameId);
			if (!game) continue;
			const result = countNbaPossessions(loadGameEvents(db, gameId), {
				homeTeamId: String(game.home_team_id),
				awayTeamId: String(game.away_team_id),
			});
			candidate.set(gameId, {
				home: result.home,
				away: result.away,
				unresolved: result.unresolved,
				reasons: result.reasons,
			});
			for (const reason of result.reasons) {
				unresolvedReasonGames.set(reason, (unresolvedReasonGames.get(reason) || 0) + 1);
				const events = result.unresolvedEvents.filter((event) => event.reason === reason).length;
				unresolvedReasonEvents.set(reason, (unresolvedReasonEvents.get(reason) || 0) + events);
			}
		}

		/** @type {Array<{gameId: string, season: string, providerHome: number, providerAway: number, candidateHome: number, candidateAway: number, candidateHomeDiff: number, candidateAwayDiff: number, boxHome: number|null, boxAway: number|null, boxHomeDiff: number|null, boxAwayDiff: number|null}>} */
		const paired = [];
		for (const [gameId, providerPossessions] of provider.byGame) {
			const game = gameRows.get(gameId);
			const gameCandidate = candidate.get(gameId);
			if (!game || !gameCandidate) continue;
			const teamRows = db.prepare(
				'SELECT team_id, fga, oreb, tov, fta FROM team_game_stats WHERE game_id=?',
			).all(gameId);
			const homeRow = teamRows.find((row) => String(row.team_id) === String(game.home_team_id));
			const awayRow = teamRows.find((row) => String(row.team_id) === String(game.away_team_id));
			const homeBox = homeRow ? estimateTeamBoxPossessions(homeRow) : null;
			const awayBox = awayRow ? estimateTeamBoxPossessions(awayRow) : null;
			const round = (value) => Math.round(value * 1000) / 1000;
			paired.push({
				gameId,
				season: String(game.season_id),
				providerHome: providerPossessions.home,
				providerAway: providerPossessions.away,
				candidateHome: gameCandidate.home,
				candidateAway: gameCandidate.away,
				candidateHomeDiff: gameCandidate.home - providerPossessions.home,
				candidateAwayDiff: gameCandidate.away - providerPossessions.away,
				boxHome: homeBox === null ? null : round(homeBox),
				boxAway: awayBox === null ? null : round(awayBox),
				boxHomeDiff: homeBox === null ? null : round(homeBox - providerPossessions.home),
				boxAwayDiff: awayBox === null ? null : round(awayBox - providerPossessions.away),
			});
		}

		const candidateDiffs = paired.flatMap((game) => [game.candidateHomeDiff, game.candidateAwayDiff]);
		const boxDiffs = paired.flatMap((game) => [game.boxHomeDiff, game.boxAwayDiff])
			.filter((value) => value !== null);
		const resolvedPaired = paired.filter((game) => {
			const result = candidate.get(game.gameId);
			return result !== undefined && result.unresolved === 0;
		});
		const resolvedCandidateDiffs = resolvedPaired
			.flatMap((game) => [game.candidateHomeDiff, game.candidateAwayDiff]);
		const resolvedBoxDiffs = resolvedPaired
			.flatMap((game) => [game.boxHomeDiff, game.boxAwayDiff])
			.filter((value) => value !== null);

		/** @type {Array<Record<string, unknown>>} */
		const bySeason = [];
		for (const season of [...new Set(paired.map((game) => game.season))].sort()) {
			const games = paired.filter((game) => game.season === season);
			const resolved = games.filter((game) => (candidate.get(game.gameId)?.unresolved ?? 1) === 0);
			bySeason.push({
				season,
				pairedGames: games.length,
				resolvedGames: resolved.length,
				candidateMae: summarise(games.flatMap((game) => [game.candidateHomeDiff, game.candidateAwayDiff])).mae,
				candidateResolvedMae: summarise(resolved
					.flatMap((game) => [game.candidateHomeDiff, game.candidateAwayDiff])).mae,
				boxMae: summarise(games.flatMap((game) => [game.boxHomeDiff, game.boxAwayDiff])
					.filter((value) => value !== null)).mae,
			});
		}

		const largestResiduals = [...paired]
			.sort((a, b) => Math.max(Math.abs(b.candidateHomeDiff), Math.abs(b.candidateAwayDiff))
				- Math.max(Math.abs(a.candidateHomeDiff), Math.abs(a.candidateAwayDiff)))
			.slice(0, 10);

		const catalogResolved = [...candidate.values()].filter((game) => game.unresolved === 0).length;

		return {
			audit: 'nba-provider-possession-candidate',
			generatedAt: new Date().toISOString(),
			database: databasePath,
			providerRoot: rawRoot,
			providerFiles: { available: provider.available, unavailable: provider.unavailable },
			catalogGamesWithPbp: catalogGames.length,
			catalogResolvedGames: catalogResolved,
			catalogUnresolvedGames: catalogGames.length - catalogResolved,
			catalogUnresolvedReasonGameCounts: Object.fromEntries([...unresolvedReasonGames].sort()),
			catalogUnresolvedReasonEventCounts: Object.fromEntries([...unresolvedReasonEvents].sort()),
			pairedGames: paired.length,
			pairedResolvedGames: resolvedPaired.length,
			pairedUnresolvedGames: paired.length - resolvedPaired.length,
			candidate: summarise(candidateDiffs),
			candidateResolvedGamesOnly: summarise(resolvedCandidateDiffs),
			boxFormula: summarise(boxDiffs),
			boxFormulaResolvedGamesOnly: summarise(resolvedBoxDiffs),
			bySeason,
			largestResiduals,
			interpretation: 'The provider advanced-box possession count is the reference; '
				+ 'the candidate is the event-sequence boundary reconstruction and the box column is the '
				+ 'documented formula. Lower candidate error is evidence that the event sequence can carry '
				+ 'possession exposure, not proof: the provider is also an event-derived number, so a '
				+ 'disagreement can be a boundary convention on either side. Nothing here is written back '
				+ 'to the catalog, and the candidate stays labelled an estimate until a league-season '
				+ 'acceptance bar is met.',
		};
	} finally {
		db.close();
	}
}

const args = process.argv.slice(2);
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
	const flags = parseFlags(args);
	const report = await compareNbaCandidateWithProvider({
		databasePath: flags.database || DEFAULT_DATABASE,
		rawRoot: flags.raw || DEFAULT_RAW,
	});
	const { bySeason, largestResiduals, ...summary } = report;
	console.log(JSON.stringify(summary, null, 2));
	console.log(JSON.stringify(bySeason, null, 2));
	if (flags.out) {
		await fs.mkdir(path.dirname(flags.out), { recursive: true });
		await fs.writeFile(flags.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
		console.log(`Report written to ${flags.out}`);
	}
}
