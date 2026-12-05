/**
 * @description Compares NBL's holding-team markers with the box possession formula.
 *
 * The NBL feed has no possession id: it publishes a row naming the team holding the ball, and
 * that row repeats after an offensive rebound. This script reports both readings -- every
 * marker, and the state runs that change team or period -- against
 * `FGA + 0.44 * FTA - OREB + TOV`. A run restarts at each period boundary because a period
 * opens with a possession even when the same team keeps the ball.
 *
 * Read-only: opens the database read-only and writes only the requested JSON artifact.
 *
 * Usage:
 *   node basketball-data/scripts/audit_nbl_marker_counts.mjs \
 *     --database=basketball-data/data/SQL/NBL.sqlite \
 *     --season=2026 \
 *     --out=docs/analysis-audits/nbl-provider-possessions-2026-12-05.json
 */

import fs from 'fs/promises';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

/**
 * @description Reads a `--name=value` flag from argv.
 * @param {string[]} argv - Process arguments.
 * @param {string} name - Flag name without dashes.
 * @returns {string|null} The value, or null when absent.
 */
function readFlag(argv, name) {
	const prefix = `--${name}=`;
	return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) || null;
}

/**
 * @description Summarises a signed error series.
 * @param {number[]} errors - Signed differences (marker or run count minus formula possessions).
 * @returns {{teamGames: number, meanAbsoluteError: number, bias: number, withinTwo: number, withinThree: number}} Summary.
 */
function summarise(errors) {
	const count = errors.length;
	if (count === 0) {
		return { teamGames: 0, meanAbsoluteError: 0, bias: 0, withinTwo: 0, withinThree: 0 };
	}
	const absolute = errors.reduce((sum, value) => sum + Math.abs(value), 0);
	return {
		teamGames: count,
		meanAbsoluteError: Number((absolute / count).toFixed(3)),
		bias: Number((errors.reduce((sum, value) => sum + value, 0) / count).toFixed(3)),
		withinTwo: errors.filter((value) => Math.abs(value) <= 2).length,
		withinThree: errors.filter((value) => Math.abs(value) <= 3).length
	};
}

const argv = process.argv.slice(2);
const databasePath = readFlag(argv, 'database');
const season = readFlag(argv, 'season');
const outPath = readFlag(argv, 'out');
if (!databasePath || !outPath) {
	console.error('Usage: node audit_nbl_marker_counts.mjs --database=<path> --season=<year> --out=<path>');
	process.exit(2);
}

const database = new DatabaseSync(path.resolve(databasePath), { readOnly: true });
const seasonFilter = season ? 'AND g.season_id = ?' : '';
const params = season ? [season] : [];

const markers = database.prepare(`
	SELECT e.game_id, e.period, e.clock, e.seconds_remaining, e.team_id, e.event_id
	FROM game_play_by_play e
	JOIN games g ON g.id = e.game_id
	WHERE e.event_type = 'possession'
	  ${seasonFilter}
	ORDER BY e.game_id, e.period, e.seconds_remaining DESC, e.event_id
`).all(...params);

const formulaRows = database.prepare(`
	SELECT t.game_id, t.team_id, t.fga + 0.44 * t.fta - t.oreb + t.tov AS possessions
	FROM team_game_stats t
	JOIN games g ON g.id = t.game_id
	WHERE g.game_state = 'final'
	  ${seasonFilter}
`).all(...params);

const rawCounts = new Map();
const runCounts = new Map();
const runs = { sameTeam: 0, sameTeamSameClock: 0, sameTeamDifferentClock: 0 };
let previousGame = null;
let previousPeriod = null;
let previousTeam = null;
let previousClock = null;

for (const marker of markers) {
	const key = `${marker.game_id}:${marker.team_id}`;
	rawCounts.set(key, (rawCounts.get(key) || 0) + 1);
	if (marker.game_id !== previousGame) {
		previousPeriod = null;
		previousTeam = null;
		previousClock = null;
		previousGame = marker.game_id;
	}
	// A run is a possession state: it changes when the team changes and restarts at a period.
	if (String(marker.period) !== String(previousPeriod) || marker.team_id !== previousTeam) {
		runCounts.set(key, (runCounts.get(key) || 0) + 1);
	} else {
		runs.sameTeam++;
		if (String(marker.clock) === String(previousClock)) runs.sameTeamSameClock++;
		else runs.sameTeamDifferentClock++;
	}
	previousPeriod = marker.period;
	previousTeam = marker.team_id;
	previousClock = marker.clock;
}

const rawErrors = [];
const runErrors = [];
for (const row of formulaRows) {
	const key = `${row.game_id}:${row.team_id}`;
	const formula = Number(row.possessions);
	if (rawCounts.has(key)) rawErrors.push(rawCounts.get(key) - formula);
	if (runCounts.has(key)) runErrors.push(runCounts.get(key) - formula);
}

const gamesWithMarkers = new Set(markers.map((marker) => marker.game_id));

const artifact = {
	generatedAt: new Date().toISOString(),
	source: 'NBL game_play_by_play event_type=possession, joined to team_game_stats',
	season: season || 'all',
	providerDefinition: {
		observed: 'Each row names the team holding the ball at that play; the feed carries no possession id.',
		repeatBehavior: 'A same-team row repeats after an offensive rebound, so a marker is not one possession.',
		collapseRule: 'Treat the maximal run of consecutive same-team rows as one possession; a run restarts at each period boundary.'
	},
	coverage: {
		gamesWithMarkers: gamesWithMarkers.size,
		markers: markers.length,
		consecutiveSameTeamPairs: runs.sameTeam,
		sameClockPairs: runs.sameTeamSameClock,
		differentClockPairs: runs.sameTeamDifferentClock
	},
	rawMarkers: summarise(rawErrors),
	possessionRuns: summarise(runErrors),
	verdict: 'not-accepted-as-measured',
	reason:
		'The feed publishes a holding team, not a possession id. Counting every marker overstates possessions ' +
		'(repeats after offensive rebounds); collapsing same-team rows understates them (a period\'s last possession ' +
		'has no closing marker). Neither reading reproduces the box formula closely enough to call the league ' +
		'measured, and no independent possession truth exists for NBL, so stints stay formula estimates.'
};

await fs.mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
await fs.writeFile(path.resolve(outPath), `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
console.log(JSON.stringify(artifact, null, 2));
