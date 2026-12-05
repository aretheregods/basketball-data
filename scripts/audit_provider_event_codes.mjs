/**
 * @file audit_provider_event_codes.mjs
 * @description Measures the provider-string to numeric event-code crosswalk
 * against each catalog's own box score, then scores the possession candidate on
 * the crosswalked stream where the provider publishes a possession count.
 *
 * The crosswalk in `src/utils/provider_event_codes.mjs` is a claim about what
 * each stored `event_type` string means. This audit tests that claim: for every
 * game with play-by-play and two box rows it counts the crosswalked made field
 * goals, attempts, made and attempted free throws, offensive and defensive
 * rebounds and turnovers per team, and compares them with the box score of the
 * same team-game. A mapping that does not reconcile is reported, not adjusted.
 *
 * Read-only: no catalog row is written.
 *
 * Usage:
 *   node scripts/audit_provider_event_codes.mjs \
 *     [--database-root=data/SQL] \
 *     [--out=../docs/analysis-audits/provider-event-codes.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import {
	crosswalkProviderEvents,
	unmappedProviderEventTypes,
} from '../src/utils/provider_event_codes.mjs';

const DEFAULT_DATABASE_ROOT = 'data/SQL';

/**
 * @description The provider-string catalogs and what each one can be scored against.
 * @type {Array<{league: string, database: string, providerCount: 'shared-game-estimate'|'none', providerCountSource: string|null}>}
 */
export const PROVIDER_STRING_LEAGUES = [
	{ league: 'bleague', database: 'BLEAGUE.sqlite', providerCount: 'shared-game-estimate', providerCountSource: 'team_game_stats provider_metrics.poss' },
	{ league: 'nbl', database: 'NBL.sqlite', providerCount: 'none', providerCountSource: null },
	{ league: 'euroleague', database: 'EUROLEAGUE.sqlite', providerCount: 'none', providerCountSource: null },
	{ league: 'eurocup', database: 'EUROCUP.sqlite', providerCount: 'none', providerCountSource: null },
	{ league: 'bnxt', database: 'BNXT.sqlite', providerCount: 'none', providerCountSource: null },
	{ league: 'korisliiga', database: 'KORISLIIGA.sqlite', providerCount: 'none', providerCountSource: null },
	{ league: 'cba', database: 'CBA.sqlite', providerCount: 'none', providerCountSource: null },
];

/**
 * @description The crosswalked counters compared with the box score.
 * @type {Array<{counter: string, boxField: string}>}
 */
const RECONCILED_COUNTERS = [
	{ counter: 'madeFieldGoals', boxField: 'fgm' },
	{ counter: 'fieldGoalAttempts', boxField: 'fga' },
	{ counter: 'madeFreeThrows', boxField: 'ftm' },
	{ counter: 'freeThrowAttempts', boxField: 'fta' },
	{ counter: 'offensiveRebounds', boxField: 'oreb' },
	{ counter: 'defensiveRebounds', boxField: 'dreb' },
	{ counter: 'turnovers', boxField: 'tov' },
];

/**
 * @description Counts the crosswalked possession counters per team for one game.
 * @param {Array<Record<string, unknown>>} events - Crosswalked numeric events.
 * @returns {Map<string, Record<string, number>>} Counters by team id.
 */
export function countCrosswalkedEvents(events) {
	/** @type {Map<string, Record<string, number>>} */
	const byTeam = new Map();
	for (const event of events) {
		const teamId = event.team_id == null ? null : String(event.team_id);
		const code = Number(event.event_type);
		const counters = [
			'fieldGoalAttempts', 'madeFieldGoals', 'freeThrowAttempts', 'madeFreeThrows',
			'offensiveRebounds', 'defensiveRebounds', 'turnovers',
		];
		if (!teamId || Number.isNaN(code) || ![1, 2, 3, 4, 5].includes(code)) continue;
		if (!byTeam.has(teamId)) {
			byTeam.set(teamId, Object.fromEntries(counters.map((counter) => [counter, 0])));
		}
		const team = byTeam.get(teamId);
		if (!team) continue;
		if (code === 1) {
			team.madeFieldGoals += 1;
			team.fieldGoalAttempts += 1;
		} else if (code === 2) team.fieldGoalAttempts += 1;
		else if (code === 3) {
			team.freeThrowAttempts += 1;
			if (String(event.shot_result || '').toLowerCase() === 'made') team.madeFreeThrows += 1;
		} else if (code === 4) {
			if (String(event.sub_type) === '1') team.offensiveRebounds += 1;
			else if (String(event.sub_type) === '0') team.defensiveRebounds += 1;
		} else if (code === 5) team.turnovers += 1;
	}
	return byTeam;
}

/**
 * @description Summarises absolute differences.
 * @param {number[]} differences - Absolute differences.
 * @returns {{count: number, exact: number, exactShare: number, mae: number, totalSigned: number}} Summary.
 */
export function summarise(differences) {
	const count = differences.length;
	if (!count) return { count: 0, exact: 0, exactShare: 0, mae: 0, totalSigned: 0 };
	const exact = differences.filter((value) => value === 0).length;
	const round = (value) => Math.round(value * 1000) / 1000;
	return {
		count,
		exact,
		exactShare: round(exact / count),
		mae: round(differences.reduce((sum, value) => sum + Math.abs(value), 0) / count),
		totalSigned: differences.reduce((sum, value) => sum + value, 0),
	};
}

/**
 * @description Measures one catalog.
 * @param {{league: string, database: string, providerCount: string, providerCountSource: string|null}} entry - League entry.
 * @param {string} databaseRoot - Directory holding the catalogs.
 * @returns {Promise<Record<string, unknown>>} Measurement.
 */
export async function auditProviderEventCodes(entry, databaseRoot) {
	const databasePath = path.join(databaseRoot, entry.database);
	const exists = await fs.access(databasePath).then(() => true).catch(() => false);
	if (!exists) return { league: entry.league, status: 'unavailable', reason: `No local catalog at ${databasePath}.` };
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const typeRows = db.prepare(
			'SELECT event_type, COUNT(*) c FROM game_play_by_play GROUP BY event_type ORDER BY c DESC',
		).all();
		const storedTypes = typeRows.map((row) => String(row.event_type));
		const unmapped = unmappedProviderEventTypes(entry.league, storedTypes);
		const games = db.prepare(
			'SELECT DISTINCT game_id FROM game_play_by_play ORDER BY game_id',
		).all().map((row) => String(row.game_id));

		/** @type {Map<string, number[]>} */
		const differences = new Map(RECONCILED_COUNTERS.map(({ counter }) => [counter, []]));
		let pairedGames = 0;
		let ignoredEventCount = 0;
		/** @type {number[]} */
		const candidateDiffs = [];
		const eventStatement = db.prepare(
			'SELECT period, clock, event_type, sub_type, team_id, player_id, description, '
			+ 'home_score, away_score, shot_result FROM game_play_by_play WHERE game_id=? '
			+ 'ORDER BY period, seconds_remaining DESC, CAST(event_id AS INTEGER)',
		);
		const boxStatement = db.prepare(
			'SELECT team_id, fgm, fga, ftm, fta, oreb, dreb, tov, provider_metrics '
			+ 'FROM team_game_stats WHERE game_id=?',
		);
		for (const gameId of games) {
			const game = db.prepare('SELECT home_team_id, away_team_id FROM games WHERE id=?').get(gameId);
			if (!game) continue;
			const teamRows = boxStatement.all(gameId);
			if (teamRows.length !== 2) continue;
			const crosswalked = crosswalkProviderEvents(eventStatement.all(gameId), entry.league);
			ignoredEventCount += crosswalked.ignoredCount;
			const byTeam = countCrosswalkedEvents(crosswalked.events);
			pairedGames += 1;
			for (const teamRow of teamRows) {
				const teamId = String(teamRow.team_id);
				const counters = byTeam.get(teamId);
				if (!counters) continue;
				for (const { counter, boxField } of RECONCILED_COUNTERS) {
					const box = Number(teamRow[boxField]);
					if (!Number.isFinite(box)) continue;
					differences.get(counter)?.push(counters[counter] - box);
				}
			}
			if (entry.providerCount === 'shared-game-estimate') {
				const provider = teamRows
					.map((row) => {
						try {
							return Number(JSON.parse(row.provider_metrics)?.poss);
						} catch {
							return Number.NaN;
						}
					})
					.filter((value) => Number.isFinite(value));
				if (provider.length === 2) {
					const result = countNbaPossessions(crosswalked.events, {
						homeTeamId: String(game.home_team_id),
						awayTeamId: String(game.away_team_id),
					});
					const candidateByTeam = new Map([
						[String(game.home_team_id), result.home],
						[String(game.away_team_id), result.away],
					]);
					for (const teamRow of teamRows) {
						const candidate = candidateByTeam.get(String(teamRow.team_id));
						const providerValue = Number(JSON.parse(teamRow.provider_metrics).poss);
						if (candidate === undefined || !Number.isFinite(providerValue)) continue;
						candidateDiffs.push(candidate - providerValue);
					}
				}
			}
		}
		const reconciliation = {};
		for (const { counter } of RECONCILED_COUNTERS) {
			reconciliation[counter] = summarise(differences.get(counter) || []);
		}
		const candidate = summarise(candidateDiffs);
		return {
			league: entry.league,
			status: 'measured',
			gamesWithPbp: games.length,
			pairedGames,
			storedEventTypes: typeRows.map((row) => ({
				eventType: String(row.event_type),
				count: Number(row.c),
			})),
			unmappedEventTypes: unmapped,
			ignoredEventCount,
			reconciliation,
			providerCount: entry.providerCount,
			providerCountSource: entry.providerCountSource,
			candidate: entry.providerCount === 'shared-game-estimate'
				? { ...candidate, note: 'Provider `poss` is one shared game estimate, so each team count is compared with it.' }
				: null,
		};
	} finally {
		db.close();
	}
}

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

const args = process.argv.slice(2);
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
	const flags = parseFlags(args);
	const databaseRoot = flags['database-root'] || DEFAULT_DATABASE_ROOT;
	/** @type {Array<Record<string, unknown>>} */
	const leagues = [];
	for (const entry of PROVIDER_STRING_LEAGUES) {
		leagues.push(await auditProviderEventCodes(entry, databaseRoot));
	}
	const report = {
		audit: 'provider-event-codes',
		generatedAt: new Date().toISOString(),
		databaseRoot,
		leagues,
		interpretation: 'A mapping is verified when the crosswalked counters reconcile with the box score of '
			+ 'the same team-game; a residual is reported, never tuned away. Reconciliation does not make the '
			+ 'numeric codes a provider truth: the crosswalk is a claim about meaning, and only the possession '
			+ 'candidate has a provider count to be scored against.',
	};
	for (const league of leagues) {
		console.log(JSON.stringify({
			league: league.league,
			status: league.status,
			gamesWithPbp: league.gamesWithPbp,
			pairedGames: league.pairedGames,
			unmapped: league.unmappedEventTypes,
			reconciliation: league.reconciliation,
			candidate: league.candidate,
		}));
	}
	if (flags.out) {
		await fs.mkdir(path.dirname(flags.out), { recursive: true });
		await fs.writeFile(flags.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
		console.log(`Report written to ${flags.out}`);
	}
}
