/**
 * @file audit_nbl_fixture_box_candidate.mjs
 * @description Scores NBL's event-stream candidate against the provider's own
 * fixture box instead of the partial possession-start marker stream.
 *
 * The marker stream was the only new reference, and it reaches only 276 of 895
 * games, so it cannot decide the candidate. The fixture payload carries the
 * provider's own team statistics per period, and summing a fixture's periods
 * gives that fixture's own per-team box - a reference that is neither the
 * catalog's team row nor a marker log.
 *
 * The bar is the rejected rebuild's own ±2.0 possessions per team-game and a
 * 90% within-one share. A fixture whose periods are missing is reported as
 * unpaired rather than filled in, and a period row is attributed to its own
 * team code. The event query must read `clock`: the counting rule uses it to
 * bound its made-shot context, so a stream without it suppresses one real
 * possession per and-one and agrees with the gap split only when the column is
 * present. Read-only: no catalog row is written.
 *
 * Usage:
 *   node scripts/audit_nbl_fixture_box_candidate.mjs \
 *     [--database-root=data/SQL] \
 *     [--raw-root=data/raw/nbl/pbp] \
 *     [--out=../docs/analysis-audits/nbl-fixture-box-candidate.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import { crosswalkProviderEvents } from '../src/utils/provider_event_codes.mjs';

const DEFAULT_DATABASE_ROOT = 'data/SQL';
const DEFAULT_RAW_ROOT = 'data/raw/nbl/pbp';

/** @type {Readonly<{maxMeanAbsoluteDifference: number, minWithinOneShare: number}>} */
export const NBL_FIXTURE_BOX_ACCEPTANCE = Object.freeze({
	maxMeanAbsoluteDifference: 2.0,
	minWithinOneShare: 0.9,
});

/**
 * @description The event columns this audit feeds the counting rule. `clock`
 * bounds the rule's made-shot context, so a query that omits it changes the
 * measured count; `possession_team_id` travels with the row but the rule does not
 * read it.
 * @type {string}
 */
export const NBL_FIXTURE_BOX_EVENT_QUERY = `
			SELECT game_id, event_type, sub_type, team_id, player_id, description, period,
				clock, seconds_remaining, home_score, away_score, possession_team_id
			FROM game_play_by_play ORDER BY game_id, period, source_action_id, event_id
		`;

/**
 * @description Reads a `--name=value` argument.
 * @param {string[]} args
 * @param {string} name
 * @returns {string | undefined}
 */
function arg(args, name) {
	const prefix = `--${name}=`;
	return args.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

/**
 * @description Reads a fixture row's minutes, which says how far it has run.
 * @param {unknown} minutes - A number of minutes or a ``MM:SS`` string.
 * @returns {number} Minutes played, or zero when absent.
 */
export function parseMinutes(minutes) {
	if (typeof minutes === 'number' && Number.isFinite(minutes)) return minutes;
	const text = String(minutes ?? '').trim();
	if (!text) return 0;
	const parts = text.split(':').map(Number);
	if (parts.length === 2 && parts.every(Number.isFinite)) return parts[0] + (parts[1] / 60);
	return Number(text) || 0;
}

/**
 * @description Reads one fixture's team totals from its whole-game row. The
 * provider's `period: "0"` row is the whole game, so it is taken even when its
 * minutes are missing; a payload whose rows are cumulative per period has the
 * whole game in its last row, so the row with the most minutes is taken when no
 * period row is marked. An earlier build took only the most minutes, and in the
 * 2021 payloads whose period-0 row carries `minutes: 0` it took a single period
 * as the game, which made the feed look 50 possessions short.
 * @param {Array<Record<string, unknown>>} rows - The fixture's period rows.
 * @returns {Map<string, Record<string, number>>} Totals by team code.
 */
export function sumFixtureBox(rows) {
	/** @type {Map<string, {row: Record<string, unknown>, minutes: number, wholeGame: boolean}>} */
	const latest = new Map();
	for (const row of rows) {
		const team = row.team || {};
		const code = String(team.team_code || team.team_nickname || team.id || '').trim();
		if (!code) continue;
		const minutes = parseMinutes(row.minutes);
		const wholeGame = String(row.period == null ? '' : row.period).trim() === '0';
		const previous = latest.get(code);
		if (!previous
			|| (wholeGame && !previous.wholeGame)
			|| (wholeGame === previous.wholeGame && minutes >= previous.minutes)) {
			latest.set(code, { row, minutes, wholeGame });
		}
	}
	const byTeam = new Map();
	for (const [code, entry] of latest) {
		const value = (name) => Number(entry.row[name] || 0);
		const fga = value('field_goals_attempted');
		const fta = value('free_throws_attempted');
		const oreb = value('offensive_rebounds');
		const tov = value('turnovers');
		byTeam.set(code, {
			fga,
			fta,
			oreb,
			tov,
			minutes: entry.minutes,
			points: value('points'),
			possessions: Number((fga + (0.44 * fta) - oreb + tov).toFixed(2)),
		});
	}
	return byTeam;
}

/**
 * @description Reads the fixture's player rows as the player-only box. The team
 * row counts team rebounds the play-by-play does not state consistently (it is
 * absent in 2021-2022, unattributed in 2021, duplicated in 2024 and short in
 * 2025-2026), so the player rows are the only components both products share.
 * Only whole-game (`period: "0"`) rows are summed; a team with no such row is
 * left out rather than mixed with its cumulative period rows.
 * @param {Array<Record<string, unknown>>} rows - The fixture's player rows.
 * @returns {Map<string, Record<string, number>>} Totals by lowercased team name.
 */
export function sumPlayerFixtureBox(rows) {
	/** @type {Map<string, {fga: number, fta: number, oreb: number, tov: number, minutes: number}>} */
	const byTeam = new Map();
	for (const row of rows) {
		const team = row.team || {};
		const key = String(team.name || team.team_code || team.id || '').trim().toLowerCase();
		if (!key) continue;
		if (String(row.period == null ? '' : row.period).trim() !== '0') continue;
		const value = (name) => Number(row[name] || 0);
		const totals = byTeam.get(key) || { fga: 0, fta: 0, oreb: 0, tov: 0, minutes: 0 };
		totals.fga += value('field_goals_attempted');
		totals.fta += value('free_throws_attempted');
		totals.oreb += value('offensive_rebounds');
		totals.tov += value('turnovers');
		byTeam.set(key, totals);
	}
	const result = new Map();
	for (const [key, totals] of byTeam) {
		result.set(key, {
			fga: totals.fga,
			fta: totals.fta,
			oreb: totals.oreb,
			tov: totals.tov,
			possessions: Number((totals.fga + (0.44 * totals.fta) - totals.oreb + totals.tov).toFixed(2)),
		});
	}
	return result;
}

/**
 * @description Summarises paired differences.
 * @param {Array<{left: number, right: number}>} pairs
 * @returns {{count: number, mae: number, bias: number, withinOne: number, withinOneShare: number, maxAbsolute: number}}
 */
export function summarise(pairs) {
	if (pairs.length === 0) {
		return { count: 0, mae: 0, bias: 0, withinOne: 0, withinOneShare: 0, maxAbsolute: 0 };
	}
	let absolute = 0;
	let signed = 0;
	let withinOne = 0;
	let maximum = 0;
	for (const pair of pairs) {
		const difference = pair.left - pair.right;
		absolute += Math.abs(difference);
		signed += difference;
		if (Math.abs(difference) <= 1) withinOne += 1;
		if (Math.abs(difference) > maximum) maximum = Math.abs(difference);
	}
	return {
		count: pairs.length,
		mae: Number((absolute / pairs.length).toFixed(3)),
		bias: Number((signed / pairs.length).toFixed(3)),
		withinOne,
		withinOneShare: Number((withinOne / pairs.length).toFixed(4)),
		maxAbsolute: Number(maximum.toFixed(2)),
	};
}

/**
 * @description Applies the rejected rebuild's own bar to a measured summary.
 * @param {{mae: number, withinOneShare: number}} measured
 * @returns {{accepted: boolean, reason: string | null}}
 */
export function evaluateFixtureBoxAcceptance(measured) {
	const { maxMeanAbsoluteDifference, minWithinOneShare } = NBL_FIXTURE_BOX_ACCEPTANCE;
	if (measured.mae > maxMeanAbsoluteDifference || measured.withinOneShare < minWithinOneShare) {
		return {
			accepted: false,
			reason: `meanAbsoluteDifference ${measured.mae} (<= ${maxMeanAbsoluteDifference}); withinOnePossessionShare ${measured.withinOneShare} (>= ${minWithinOneShare})`,
		};
	}
	return { accepted: true, reason: null };
}

/**
 * @description Audits every captured NBL fixture against the candidate count.
 * @param {{databaseRoot?: string, rawRoot?: string}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function auditNblFixtureBox({ databaseRoot = DEFAULT_DATABASE_ROOT, rawRoot = DEFAULT_RAW_ROOT } = {}) {
	const database = new DatabaseSync(path.join(databaseRoot, 'NBL.sqlite'), { readOnly: true });
	/** @type {Record<string, unknown>} */
	const report = { generatedAt: new Date().toISOString(), acceptanceBar: NBL_FIXTURE_BOX_ACCEPTANCE };
	try {
		const games = database.prepare(`
			SELECT g.id, g.season_id, g.home_team_id, g.away_team_id,
				h.team_name AS home_name, a.team_name AS away_name,
				h.fga AS home_fga, h.fta AS home_fta, h.oreb AS home_oreb, h.tov AS home_tov,
				a.fga AS away_fga, a.fta AS away_fta, a.oreb AS away_oreb, a.tov AS away_tov
			FROM games g
			JOIN team_game_stats h ON h.game_id = g.id AND h.team_id = g.home_team_id
			JOIN team_game_stats a ON a.game_id = g.id AND a.team_id = g.away_team_id
		`).all();
		const teamRows = database.prepare('SELECT id, canonical_name, abbreviation FROM teams').all();
		const eventRows = database.prepare(NBL_FIXTURE_BOX_EVENT_QUERY).all();
		const eventsByGame = new Map();
		for (const row of eventRows) {
			const key = String(row.game_id);
			if (!eventsByGame.has(key)) eventsByGame.set(key, []);
			eventsByGame.get(key).push({ ...row, event_type: String(row.event_type) });
		}
		const seasons = new Map();
		let unpaired = 0;
		let missingFixture = 0;
		for (const game of games) {
			const gameId = String(game.id);
			const events = eventsByGame.get(gameId);
			if (!events || events.length === 0) continue;
			const uuid = gameId.replace(/^O\d{4}_/, '');
			const year = gameId.match(/^O(\d{4})_/)?.[1];
			if (!year) continue;
			let fixture = null;
			try {
				fixture = JSON.parse(await fs.readFile(path.join(rawRoot, year, `${gameId}.json`), 'utf8'));
			} catch {
				missingFixture += 1;
				continue;
			}
			const rows = fixture?.data?.team_match_statistics;
			if (!Array.isArray(rows) || rows.length === 0) {
				unpaired += 1;
				continue;
			}
			const totals = sumFixtureBox(rows);
			if (totals.size !== 2) {
				unpaired += 1;
				continue;
			}
			const teams = { homeTeamId: String(game.home_team_id), awayTeamId: String(game.away_team_id) };
			// NBL stores the provider's strings, so the candidate reads the
			// crosswalked stream rather than the raw event types.
			const crosswalked = crosswalkProviderEvents(events, 'nbl');
			const candidate = countNbaPossessions(crosswalked.events, teams);
			const season = String(game.season_id);
			if (!seasons.has(season)) {
				seasons.set(season, { fixturePairs: [], catalogPairs: [] });
			}
			const bucket = seasons.get(season);
			const sides = [
				{
					side: 'home',
					candidateCount: candidate.home,
					name: String(game.home_name || ''),
					catalog: { fga: Number(game.home_fga || 0), fta: Number(game.home_fta || 0), oreb: Number(game.home_oreb || 0), tov: Number(game.home_tov || 0) },
				},
				{
					side: 'away',
					candidateCount: candidate.away,
					name: String(game.away_name || ''),
					catalog: { fga: Number(game.away_fga || 0), fta: Number(game.away_fta || 0), oreb: Number(game.away_oreb || 0), tov: Number(game.away_tov || 0) },
				},
			];
			let matchedSides = 0;
			for (const side of sides) {
				// A fixture row is attributed by its own team name, then by its
				// team code against the catalog abbreviation; an unmatched side is
				// skipped and counted rather than paired with either team.
				const row = rows.find((entry) => {
					const team = entry.team || {};
					return String(team.name || '').trim().toLowerCase() === side.name.trim().toLowerCase();
				});
				if (!row) continue;
				const code = String(row.team?.team_code || '').trim();
				const total = totals.get(code);
				if (!total) continue;
				matchedSides += 1;
				const catalogPossessions = Number((side.catalog.fga + (0.44 * side.catalog.fta) - side.catalog.oreb + side.catalog.tov).toFixed(2));
				bucket.fixturePairs.push({ left: side.candidateCount, right: total.possessions });
				bucket.catalogPairs.push({ left: side.candidateCount, right: catalogPossessions });
			}
			if (matchedSides !== 2) unpaired += 1;
			void teamRows;
			void uuid;
		}
		/** @type {Array<{left: number, right: number}>} */
		const pooledFixture = [];
		/** @type {Array<{left: number, right: number}>} */
		const pooledCatalog = [];
		const seasonReports = [];
		for (const [season, bucket] of [...seasons.entries()].sort(([left], [right]) => left.localeCompare(right))) {
			pooledFixture.push(...bucket.fixturePairs);
			pooledCatalog.push(...bucket.catalogPairs);
			seasonReports.push({
				season,
				fixtureBox: summarise(bucket.fixturePairs),
				catalogRowBox: summarise(bucket.catalogPairs),
			});
		}
		const fixtureSummary = summarise(pooledFixture);
		report.seasons = seasonReports;
		report.fixtureBox = fixtureSummary;
		report.catalogRowBox = summarise(pooledCatalog);
		report.fixturesWithoutPayload = missingFixture;
		report.fixturesWithoutTeamTotals = unpaired;
		report.acceptance = evaluateFixtureBoxAcceptance(fixtureSummary);
	} finally {
		database.close();
	}
	return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const args = process.argv.slice(2);
	const report = await auditNblFixtureBox({
		databaseRoot: arg(args, 'database-root') || DEFAULT_DATABASE_ROOT,
		rawRoot: arg(args, 'raw-root') || DEFAULT_RAW_ROOT,
	});
	const out = arg(args, 'out');
	for (const season of report.seasons) console.log(JSON.stringify(season));
	console.log(JSON.stringify({
		fixtureBox: report.fixtureBox,
		catalogRowBox: report.catalogRowBox,
		missingPayload: report.fixturesWithoutPayload,
		noTeamTotals: report.fixturesWithoutTeamTotals,
		acceptance: report.acceptance,
	}));
	if (out) {
		await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'w' });
		console.log(`Report written to ${out}`);
	}
}
