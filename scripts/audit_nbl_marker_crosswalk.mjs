/**
 * @file audit_nbl_marker_crosswalk.mjs
 * @description Re-scores NBL's possession-start marker stream through the
 * crosswalk, because the earlier marker rebuild was rejected without the stream.
 *
 * NBL's live feed marks each possession with an `action_type: 'possession'` row
 * that names the team holding the ball. The crosswalk used to ignore those rows
 * with a reason, so the marker stream could not be compared with anything the
 * crosswalk produced and the rejected rebuild was measured against the box
 * estimate alone. The crosswalk now carries the marker as
 * `PROVIDER_MARKER_CODES.POSSESSION_MARKER`, which lets this audit count the
 * provider's own possession starts per team from the same stream the rules read.
 *
 * Three counts are compared per team-game: the provider's markers, the
 * crosswalked event-stream candidate and the box formula. The markers are the
 * provider's declaration, so a marker count that disagrees with the box is the
 * provider's own count difference and never "corrected". A marker row without a
 * team is counted as unattributed instead of being assigned to either side.
 *
 * Read-only: no catalog row is written.
 *
 * Usage:
 *   node scripts/audit_nbl_marker_crosswalk.mjs \
 *     [--database-root=data/SQL] \
 *     [--out=../docs/analysis-audits/nbl-marker-crosswalk.json]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';
import {
	crosswalkProviderEvents,
	NUMERIC_EVENT_CODES,
	PROVIDER_MARKER_CODES,
} from '../src/utils/provider_event_codes.mjs';

const DEFAULT_DATABASE_ROOT = 'data/SQL';

/**
 * @description Declared bar for a marker-derived count, in possessions per
 * team-game, taken from the rejected rebuild's own ±2.0 gate.
 */
export const NBL_MARKER_ACCEPTANCE = Object.freeze({
	maxMeanAbsoluteDifference: 2.0,
	minWithinOneShare: 0.9,
});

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
 * @description Counts the marker rows in one crosswalked stream.
 * @param {Array<Record<string, unknown>>} events
 * @param {{homeTeamId: string, awayTeamId: string}} teams
 * @returns {{home: number, away: number, unattributed: number, rows: number}} Marker counts.
 */
export function countMarkers(events, teams) {
	const counts = { home: 0, away: 0, unattributed: 0, rows: 0 };
	for (const event of events) {
		if (Number(event.event_type) !== PROVIDER_MARKER_CODES.POSSESSION_MARKER) continue;
		counts.rows += 1;
		const teamId = event.team_id == null ? null : String(event.team_id);
		if (teamId === teams.homeTeamId) counts.home += 1;
		else if (teamId === teams.awayTeamId) counts.away += 1;
		else counts.unattributed += 1;
	}
	return counts;
}

/**
 * @description The box formula the marker rebuild was previously compared with.
 * @param {Record<string, unknown>} row - Team box row.
 * @returns {number} Estimated possessions.
 */
function boxPossessions(row) {
	const value = (name) => Number(row[name] || 0);
	return Number((value('fga') + (0.44 * value('fta')) - value('oreb') + value('tov')).toFixed(1));
}

/**
 * @description Mean absolute difference, within-one share and bias from pairs.
 * @param {Array<{left: number, right: number}>} pairs
 * @returns {{count: number, mae: number, bias: number, withinOne: number, withinOneShare: number}}
 */
export function summarise(pairs) {
	if (pairs.length === 0) return { count: 0, mae: 0, bias: 0, withinOne: 0, withinOneShare: 0 };
	let absolute = 0;
	let signed = 0;
	let withinOne = 0;
	for (const pair of pairs) {
		const difference = pair.left - pair.right;
		absolute += Math.abs(difference);
		signed += difference;
		if (Math.abs(difference) <= 1) withinOne += 1;
	}
	return {
		count: pairs.length,
		mae: Number((absolute / pairs.length).toFixed(3)),
		bias: Number((signed / pairs.length).toFixed(3)),
		withinOne,
		withinOneShare: Number((withinOne / pairs.length).toFixed(4)),
	};
}

/**
 * @description Applies the declared bar to a measured summary.
 * @param {{mae: number, withinOneShare: number}} measured
 * @returns {{accepted: boolean, reason: string|null}}
 */
export function evaluateMarkerAcceptance(measured) {
	if (measured.mae > NBL_MARKER_ACCEPTANCE.maxMeanAbsoluteDifference) {
		return {
			accepted: false,
			reason: `meanAbsoluteDifference ${measured.mae} misses <= ${NBL_MARKER_ACCEPTANCE.maxMeanAbsoluteDifference} possessions per team-game; withinOnePossessionShare ${measured.withinOneShare} misses >= ${NBL_MARKER_ACCEPTANCE.minWithinOneShare}`,
		};
	}
	if (measured.withinOneShare < NBL_MARKER_ACCEPTANCE.minWithinOneShare) {
		return {
			accepted: false,
			reason: `withinOnePossessionShare ${measured.withinOneShare} misses >= ${NBL_MARKER_ACCEPTANCE.minWithinOneShare}`,
		};
	}
	return { accepted: true, reason: null };
}

/**
 * @description Audits every NBL season's marker stream with the crosswalk.
 * @param {{databaseRoot?: string}} options
 * @returns {Promise<Record<string, unknown>>} Report.
 */
export async function auditNblMarkerCrosswalk({ databaseRoot = DEFAULT_DATABASE_ROOT } = {}) {
	const databaseFiles = (await fs.readdir(databaseRoot))
		.filter((name) => /^NBL.*\.sqlite$/.test(name));
	/** @type {Array<Record<string, unknown>>} */
	const seasons = [];
	/** @type {Array<{left: number, right: number}>} */
	const pooledMarkerVsBox = [];
	/** @type {Array<{left: number, right: number}>} */
	const pooledMarkerVsCandidate = [];
	for (const databaseFile of databaseFiles) {
		const database = new DatabaseSync(path.join(databaseRoot, databaseFile), { readOnly: true });
		try {
			const games = database.prepare(`
				SELECT g.id, g.season_id, g.home_team_id, g.away_team_id
				FROM games g
				JOIN team_game_stats h ON h.game_id = g.id AND h.team_id = g.home_team_id
				JOIN team_game_stats a ON a.game_id = g.id AND a.team_id = g.away_team_id
			`).all();
			const boxRows = database.prepare('SELECT game_id, team_id, fga, fta, oreb, tov FROM team_game_stats').all();
			const boxByGameTeam = new Map(boxRows.map((row) => [`${row.game_id}:${row.team_id}`, row]));
			const eventRows = database.prepare(`
				SELECT game_id, event_type, team_id, player_id, description, period, sub_type
				FROM game_play_by_play ORDER BY game_id, period, source_action_id, event_id
			`).all();
			const eventsByGame = new Map();
			for (const row of eventRows) {
				const key = String(row.game_id);
				if (!eventsByGame.has(key)) eventsByGame.set(key, []);
				eventsByGame.get(key).push({ ...row, event_type: String(row.event_type) });
			}
			/** @type {Array<{left: number, right: number}>} */
			const markerVsBox = [];
			/** @type {Array<{left: number, right: number}>} */
			const markerVsCandidate = [];
			let markerRows = 0;
			let unattributed = 0;
			let gamesScored = 0;
			for (const game of games) {
				const gameId = String(game.id);
				const events = eventsByGame.get(gameId);
				if (!events || events.length === 0) continue;
				const homeTeamId = String(game.home_team_id);
				const awayTeamId = String(game.away_team_id);
				const crosswalked = crosswalkProviderEvents(events, 'nbl');
				const markers = countMarkers(crosswalked.events, { homeTeamId, awayTeamId });
				if (markers.rows === 0) continue;
				markerRows += markers.rows;
				unattributed += markers.unattributed;
				const candidate = countNbaPossessions(crosswalked.events, { homeTeamId, awayTeamId });
				const sides = [
					{ teamId: homeTeamId, markers: markers.home, candidate: candidate.home },
					{ teamId: awayTeamId, markers: markers.away, candidate: candidate.away },
				];
				gamesScored += 1;
				for (const side of sides) {
					const box = boxByGameTeam.get(`${gameId}:${side.teamId}`);
					if (!box) continue;
					markerVsBox.push({ left: side.markers, right: boxPossessions(box) });
					markerVsCandidate.push({ left: side.markers, right: side.candidate });
				}
			}
			pooledMarkerVsBox.push(...markerVsBox);
			pooledMarkerVsCandidate.push(...markerVsCandidate);
			const observed = summarise(markerVsBox);
			const candidateObserved = summarise(markerVsCandidate);
			seasons.push({
				season: games[0]?.season_id ?? databaseFile.replace(/\.sqlite$/, ''),
				games: games.length,
				gamesScored,
				markerRows,
				unattributedMarkers: unattributed,
				markersVsBox: observed,
				markersVsCandidate: candidateObserved,
				acceptance: evaluateMarkerAcceptance(observed),
			});
		} finally {
			database.close();
		}
	}
	const pooled = summarise(pooledMarkerVsBox);
	return {
		generatedAt: new Date().toISOString(),
		acceptanceBar: NBL_MARKER_ACCEPTANCE,
		markerCode: PROVIDER_MARKER_CODES.POSSESSION_MARKER,
		seasons,
		markersVsBox: pooled,
		markersVsCandidate: summarise(pooledMarkerVsCandidate),
		acceptance: evaluateMarkerAcceptance(pooled),
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	const args = process.argv.slice(2);
	const databaseRoot = arg(args, 'database-root') || DEFAULT_DATABASE_ROOT;
	const out = arg(args, 'out');
	const report = await auditNblMarkerCrosswalk({ databaseRoot });
	for (const season of report.seasons) {
		console.log(JSON.stringify(season));
	}
	if (out) {
		await fs.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'w' });
		console.log(`Report written to ${out}`);
	}
}
