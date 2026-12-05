/**
 * @file audit_possession_candidate_league_coverage.mjs
 * @description Reports, for all nine catalogs, whether the event-sequence
 * possession candidate can be scored against a provider possession reference.
 *
 * The candidate in `src/utils/possession_reconciliation.mjs` is written against
 * the numeric normalized event types (`1`–`13`). Only the NBA and WNBA catalogs
 * store those codes; the other seven store the provider's own strings
 * (`2FGM`, `DRB`, `FOUL`, `period`, …), so the rules cannot be applied there
 * without an explicit crosswalk. A provider possession reference also has to
 * exist: the NBA and WNBA advanced box publishes a per-team `possessions`
 * count, B.League publishes one shared game `poss`, and NBL publishes start
 * markers rather than a count.
 *
 * This audit measures the leagues that have both and names the exact reason for
 * every league that does not. It is read-only and writes nothing to a catalog.
 *
 * Usage:
 *   node scripts/audit_possession_candidate_league_coverage.mjs \
 *     [--database-root=data/SQL] \
 *     [--raw-root=data/raw] \
 *     [--out=../docs/analysis-audits/possession-candidate-league-coverage.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import { crosswalkProviderEvents } from '../src/utils/provider_event_codes.mjs';
import {
	compareNbaCandidateWithProvider,
	evaluateAcceptance,
	summarise,
} from './audit_nba_provider_possession_candidate.mjs';

const DEFAULT_DATABASE_ROOT = 'data/SQL';
const DEFAULT_RAW_ROOT = 'data/raw';

/**
 * @description Every supported catalog with why the candidate is or is not
 * measurable against a provider possession reference.
 * @type {Array<{league: string, database: string, eventSchema: 'numeric'|'provider-string', reference: 'provider-team-possessions'|'provider-shared-game-estimate'|'none', referenceSource: string|null, blockedReason: string|null}>}
 */
export const POSSESSION_CANDIDATE_LEAGUES = [
	{
		league: 'nba',
		database: 'NBA.sqlite',
		eventSchema: 'numeric',
		reference: 'provider-team-possessions',
		referenceSource: 'provider-native boxscoreadvanced team possessions',
		blockedReason: null,
	},
	{
		league: 'wnba',
		database: 'WNBA.sqlite',
		eventSchema: 'numeric',
		reference: 'provider-team-possessions',
		referenceSource: 'team_game_stats provider_metrics.possessions',
		blockedReason: null,
	},
	{
		league: 'bleague',
		database: 'BLEAGUE.sqlite',
		eventSchema: 'provider-string',
		reference: 'provider-shared-game-estimate',
		referenceSource: 'team_game_stats provider_metrics.poss (shared game estimate, 602 games)',
		blockedReason: null,
	},
	{
		league: 'nbl',
		database: 'NBL.sqlite',
		eventSchema: 'provider-string',
		reference: 'none',
		referenceSource: null,
		blockedReason: 'The crosswalk now reads the provider\'s possession-start markers as their own '
			+ 'class, so the marker stream was re-scored instead of being compared with the box alone: '
			+ 'the markers cover only 276 of 895 games and are 31.05 possessions short per team-game '
			+ 'where they appear (MAE 35.581, 9.78% within one), which fails the rebuild\'s own ±2.0 '
			+ 'gate — the stream is partial, so there is no complete count to score against '
			+ '(scripts/audit_nbl_marker_crosswalk.mjs).',
	},
	{
		league: 'euroleague',
		database: 'EUROLEAGUE.sqlite',
		eventSchema: 'provider-string',
		reference: 'none',
		referenceSource: null,
		blockedReason: 'The crosswalk produces a numeric stream, but the widget payload publishes no '
			+ 'per-team possession count, so there is no reference to score against.',
	},
	{
		league: 'eurocup',
		database: 'EUROCUP.sqlite',
		eventSchema: 'provider-string',
		reference: 'none',
		referenceSource: null,
		blockedReason: 'The crosswalk produces a numeric stream, but the widget payload publishes no '
			+ 'per-team possession count, so there is no reference to score against.',
	},
	{
		league: 'bnxt',
		database: 'BNXT.sqlite',
		eventSchema: 'provider-string',
		reference: 'none',
		referenceSource: null,
		blockedReason: 'The crosswalk produces a numeric stream, but the widget payload publishes no '
			+ 'per-team possession count, so there is no reference to score against.',
	},
	{
		league: 'korisliiga',
		database: 'KORISLIIGA.sqlite',
		eventSchema: 'provider-string',
		reference: 'none',
		referenceSource: null,
		blockedReason: 'The crosswalk produces a numeric stream, but the widget payload publishes no '
			+ 'per-team possession count, so there is no reference to score against.',
	},
	{
		league: 'cba',
		database: 'CBA.sqlite',
		eventSchema: 'provider-string',
		reference: 'none',
		referenceSource: null,
		blockedReason: 'The crosswalk produces a numeric stream, but the provider payload publishes no '
			+ 'per-team possession count, so there is no reference to score against.',
	},
];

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
 * @description Scores the candidate against a provider `possessions` value that
 * is stored per team row in `team_game_stats.provider_metrics`.
  * @param {string} databasePath - Catalog path.
 * @param {{league?: string, metricKey?: string, sharedGameEstimate?: boolean}} [options] - Provider
 *   metric key, and the catalog whose stored event strings need crosswalking first.
	 * @returns {{pairedGames: number, closedGames: number, candidate: ReturnType<typeof summarise>, boxFormula: ReturnType<typeof summarise>, closedCandidate: ReturnType<typeof summarise>, closedBoxFormula: ReturnType<typeof summarise>, acceptance: ReturnType<typeof evaluateAcceptance>, unresolvedReasonGameCounts: Record<string, number>, crosswalked: boolean}} Measurement.
 */
export function measureStoredProviderPossessions(databasePath, options = {}) {
	const metricKey = options.metricKey || 'possessions';
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const providerRows = db.prepare(
			'SELECT game_id, team_id, provider_metrics FROM team_game_stats '
			+ `WHERE provider_metrics LIKE '%"${metricKey}"%'`,
		).all();
		/** @type {Map<string, Map<string, number>>} */
		const providerByGame = new Map();
		for (const row of providerRows) {
			const gameId = String(row.game_id);
			let metrics;
			try {
				metrics = JSON.parse(row.provider_metrics);
			} catch {
				continue;
			}
			const possessions = Number(metrics?.[metricKey]);
			if (!Number.isFinite(possessions)) continue;
			if (!providerByGame.has(gameId)) providerByGame.set(gameId, new Map());
			providerByGame.get(gameId)?.set(String(row.team_id), possessions);
		}
		/** @type {number[]} */
		const candidateDiffs = [];
		/** @type {number[]} */
		const boxDiffs = [];
		/** @type {number[]} */
		const closedCandidateDiffs = [];
		/** @type {number[]} */
		const closedBoxDiffs = [];
		/** @type {Map<string, number>} */
		const unresolvedReasons = new Map();
		let closedGames = 0;
		let pairedGames = 0;
		for (const [gameId, providerByTeam] of providerByGame) {
			const game = db.prepare('SELECT home_team_id, away_team_id FROM games WHERE id=?').get(gameId);
			if (!game) continue;
			const storedEvents = db.prepare(
				'SELECT period, clock, event_type, sub_type, team_id, player_id, description, '
				+ 'home_score, away_score, shot_result FROM game_play_by_play WHERE game_id=? '
				+ 'ORDER BY period, seconds_remaining DESC, CAST(event_id AS INTEGER)',
			).all(gameId);
			if (!storedEvents.length) continue;
			// A provider-string catalog cannot feed the numeric rules directly: the
			// crosswalk produces the numeric stream, and an ignored row is dropped
			// rather than given a code the rules would act on.
			const events = options.league
				? crosswalkProviderEvents(storedEvents, options.league).events
				: storedEvents;
			// Some catalogs leave `team_id` null on a rebound or turnover row even
			// though the description names the team. The candidate takes the team
			// names for exactly that case, so supply the catalog's own names rather
			// than reporting a normalization gap the candidate already covers.
			const nameRows = db.prepare(
				'SELECT id, canonical_name, abbreviation FROM teams WHERE id IN (?, ?)',
			).all(String(game.home_team_id), String(game.away_team_id));
			const namesFor = (teamId) => nameRows
				.filter((row) => String(row.id) === teamId)
				.flatMap((row) => [row.canonical_name, row.abbreviation])
				.filter((name) => typeof name === 'string' && name.trim().length > 0);
			const result = countNbaPossessions(events, {
				homeTeamId: String(game.home_team_id),
				awayTeamId: String(game.away_team_id),
				homeTeamNames: namesFor(String(game.home_team_id)),
				awayTeamNames: namesFor(String(game.away_team_id)),
			});
			for (const reason of result.reasons) {
				unresolvedReasons.set(reason, (unresolvedReasons.get(reason) || 0) + 1);
			}
			if (result.unresolved === 0) closedGames += 1;
			pairedGames += 1;
			const candidateByTeam = new Map([
				[String(game.home_team_id), result.home],
				[String(game.away_team_id), result.away],
			]);
			const closed = result.unresolved === 0;
			for (const [teamId, providerPossessions] of providerByTeam) {
				const candidatePossessions = candidateByTeam.get(teamId);
				if (candidatePossessions === undefined) continue;
				candidateDiffs.push(candidatePossessions - providerPossessions);
				if (closed) closedCandidateDiffs.push(candidatePossessions - providerPossessions);
				const box = db.prepare(
					'SELECT fga, oreb, tov, fta FROM team_game_stats WHERE game_id=? AND team_id=?',
				).get(gameId, teamId);
				if (!box) continue;
				const values = [box.fga, box.oreb, box.tov, box.fta].map((value) => Number(value));
				if (values.some((value) => !Number.isFinite(value))) continue;
				const [fga, oreb, tov, fta] = values;
				const boxDifference = fga - oreb + tov + 0.44 * fta - providerPossessions;
				boxDiffs.push(boxDifference);
				if (closed) closedBoxDiffs.push(boxDifference);
			}
		}
		const candidate = summarise(candidateDiffs);
		const boxFormula = summarise(boxDiffs);
		return {
			pairedGames,
			closedGames,
			candidate,
			boxFormula,
			closedCandidate: summarise(closedCandidateDiffs),
			closedBoxFormula: summarise(closedBoxDiffs),
			acceptance: evaluateAcceptance(candidate, boxFormula),
			unresolvedReasonGameCounts: Object.fromEntries([...unresolvedReasons].sort()),
			crosswalked: Boolean(options.league),
		};
	} finally {
		db.close();
	}
}

/**
 * @description Builds the nine-league coverage report.
 * @param {{databaseRoot: string, rawRoot: string, nbaRawRoot: string}} options - Paths to read.
 * @returns {Promise<Record<string, unknown>>} Coverage report.
 */
export async function auditPossessionCandidateCoverage({ databaseRoot, rawRoot, nbaRawRoot }) {
	/** @type {Array<Record<string, unknown>>} */
	const leagues = [];
	for (const entry of POSSESSION_CANDIDATE_LEAGUES) {
		const databasePath = path.join(databaseRoot, entry.database);
		const exists = await fs.access(databasePath).then(() => true).catch(() => false);
		if (!exists) {
			leagues.push({
				league: entry.league,
				status: 'unavailable',
				eventSchema: entry.eventSchema,
				reference: entry.reference,
				referenceSource: entry.referenceSource,
				reason: `No local catalog at ${databasePath}.`,
			});
			continue;
		}
		if (entry.league === 'nba') {
			const report = await compareNbaCandidateWithProvider({
				databasePath,
				rawRoot: nbaRawRoot,
			});
			leagues.push({
				league: entry.league,
				status: recordStatus(report.acceptance.accepted),
				eventSchema: entry.eventSchema,
				reference: entry.reference,
				referenceSource: entry.referenceSource,
				providerFiles: report.providerFiles,
				catalogGamesWithPbp: report.catalogGamesWithPbp,
				catalogClosedGames: report.catalogResolvedGames,
				pairedGames: report.pairedGames,
				closedGames: report.pairedResolvedGames,
				candidate: report.candidate,
				boxFormula: report.boxFormula,
				closedCandidate: report.candidateResolvedGamesOnly,
				closedBoxFormula: report.boxFormulaResolvedGamesOnly,
				unresolvedReasonGameCounts: report.pairedUnresolvedReasonGameCounts,
				acceptance: {
					accepted: report.acceptance.accepted,
					reason: report.acceptance.reason,
				},
				bySeason: report.bySeason,
			});
			continue;
		}
		if (entry.reference === 'none') {
			const games = (() => {
				const db = new DatabaseSync(databasePath, { readOnly: true });
				try {
					return db.prepare('SELECT COUNT(DISTINCT game_id) c FROM game_play_by_play').get().c;
				} finally {
					db.close();
				}
			})();
			leagues.push({
				league: entry.league,
				status: 'unavailable',
				eventSchema: entry.eventSchema,
				reference: entry.reference,
				referenceSource: entry.referenceSource,
				catalogGamesWithPbp: games,
				reason: entry.blockedReason,
			});
			continue;
		}
		const measurement = measureStoredProviderPossessions(databasePath, entry.reference === 'provider-shared-game-estimate'
			? { league: entry.league, metricKey: 'poss', sharedGameEstimate: true }
			: { metricKey: 'possessions' });
		leagues.push({
			league: entry.league,
			status: recordStatus(measurement.acceptance.accepted),
			eventSchema: entry.eventSchema,
			reference: entry.reference,
			referenceSource: entry.referenceSource,
			pairedGames: measurement.pairedGames,
			closedGames: measurement.closedGames,
			candidate: measurement.candidate,
			boxFormula: measurement.boxFormula,
			crosswalked: measurement.crosswalked,
			closedCandidate: measurement.closedCandidate,
			closedBoxFormula: measurement.closedBoxFormula,
			acceptance: {
				accepted: measurement.acceptance.accepted,
				reason: measurement.acceptance.reason,
			},
			unresolvedReasonGameCounts: measurement.unresolvedReasonGameCounts,
		});
	}
	const measured = leagues.filter((league) => league.status !== 'unavailable');
	return {
		audit: 'possession-candidate-league-coverage',
		generatedAt: new Date().toISOString(),
		databaseRoot,
		rawRoot,
		bar: {
			maxMeanAbsoluteDifference: 2.0,
			minWithinOneShare: 0.9,
			beatBoxFormula: true,
			declaredAt: '2026-12-05',
		},
		measuredLeagues: measured.map((league) => league.league),
		unavailableLeagues: leagues.filter((league) => league.status === 'unavailable')
			.map((league) => league.league),
		acceptedLeagues: measured.filter((league) => league.acceptance?.accepted === true)
			.map((league) => league.league),
		rejectedLeagues: measured.filter((league) => league.acceptance?.accepted === false)
			.map((league) => league.league),
		leagues,
		interpretation: 'Two of nine leagues can be scored: the candidate needs the numeric event codes '
			+ 'and the provider has to publish a possession count. The seven that cannot be scored are '
			+ 'reported with their exact missing part, never as a pass and never with a box-derived proxy '
			+ 'standing in for the reference. An accepted league is a labelled analysis input inside the '
			+ 'declared tolerance, not provider parity.',
	};
}

/**
 * @description Maps an acceptance verdict to a record status.
 * @param {boolean} accepted - Whether the season cleared the declared bar.
 * @returns {'accepted'|'rejected'} Status.
 */
function recordStatus(accepted) {
	return accepted ? 'accepted' : 'rejected';
}

const args = process.argv.slice(2);
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
	const flags = parseFlags(args);
	const rawRoot = flags['raw-root'] || DEFAULT_RAW_ROOT;
	const report = await auditPossessionCandidateCoverage({
		databaseRoot: flags['database-root'] || DEFAULT_DATABASE_ROOT,
		rawRoot,
		nbaRawRoot: flags['nba-raw'] || path.join(rawRoot, 'nba/provider-native'),
	});
	for (const league of report.leagues) {
		const summary = {
			league: league.league,
			status: league.status,
			eventSchema: league.eventSchema,
			reference: league.reference,
			pairedGames: league.pairedGames,
			closedGames: league.closedGames,
			candidateMae: league.candidate?.mae,
			boxMae: league.boxFormula?.mae,
			acceptance: league.acceptance,
			reason: league.reason,
		};
		console.log(JSON.stringify(summary));
	}
	console.log(JSON.stringify({
		measuredLeagues: report.measuredLeagues,
		unavailableLeagues: report.unavailableLeagues,
		acceptedLeagues: report.acceptedLeagues,
		rejectedLeagues: report.rejectedLeagues,
	}));
	if (flags.out) {
		await fs.mkdir(path.dirname(flags.out), { recursive: true });
		await fs.writeFile(flags.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
		console.log(`Report written to ${flags.out}`);
	}
}
