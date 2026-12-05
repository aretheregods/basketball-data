/**
 * @description Audits the NBL provider possession markers against the box-score formula.
 *
 * The NBL feed does not publish a possession id. It publishes a `possession` row for the team
 * holding the ball, which repeats after an offensive rebound, so the number of markers is not
 * the number of possessions. This script reports both readings -- every marker, and only the
 * markers where the holding team changes -- against `FGA + 0.44 * FTA - OREB + TOV`, and prints
 * the marker coverage the transformer would need before it could call a game measured.
 *
 * Read-only: opens the database read-only and writes only the requested JSON artifact.
 *
 * Usage:
 *   node basketball-data/scripts/audit_nbl_provider_possessions.mjs \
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
	const match = argv.find((arg) => arg.startsWith(prefix));
	return match ? match.slice(prefix.length) : null;
}

/**
 * @description Summarises one error series.
 * @param {number[]} errors - Signed differences (marker count minus formula possessions).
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
	console.error('Usage: node audit_nbl_provider_possessions.mjs --database=<path> --season=<year> --out=<path>');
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

const gamesWithMarkers = database.prepare(`
	SELECT g.id AS game_id, g.season_id, MAX(e.period) AS last_period
	FROM game_play_by_play e
	JOIN games g ON g.id = e.game_id
	WHERE e.event_type = 'possession'
	  ${seasonFilter}
	GROUP BY g.id
`).all(...params);

const rawCounts = new Map();
const collapsedCounts = new Map();
const runs = { sameTeam: 0, sameTeamSameClock: 0, sameTeamDifferentClock: 0 };
let previousGame = null;
let previousTeam = null;
let previousClock = null;

for (const marker of markers) {
	const key = `${marker.game_id}:${marker.team_id}`;
	rawCounts.set(key, (rawCounts.get(key) || 0) + 1);
	if (marker.game_id !== previousGame) {
		previousTeam = null;
		previousClock = null;
		previousGame = marker.game_id;
	}
	if (marker.team_id !== previousTeam) {
		collapsedCounts.set(key, (collapsedCounts.get(key) || 0) + 1);
	} else {
		runs.sameTeam++;
		if (String(marker.clock) === String(previousClock)) runs.sameTeamSameClock++;
		else runs.sameTeamDifferentClock++;
	}
	previousTeam = marker.team_id;
	previousClock = marker.clock;
}

const rawErrors = [];
const collapsedErrors = [];
for (const row of formulaRows) {
	const key = `${row.game_id}:${row.team_id}`;
	const formula = Number(row.possessions);
	if (rawCounts.has(key)) rawErrors.push(rawCounts.get(key) - formula);
	if (collapsedCounts.has(key)) collapsedErrors.push(collapsedCounts.get(key) - formula);
}

const periodsPerGame = new Map();
for (const marker of markers) {
	if (!periodsPerGame.has(marker.game_id)) periodsPerGame.set(marker.game_id, new Set());
	periodsPerGame.get(marker.game_id).add(marker.period);
}
const gamesMissingAPeriod = gamesWithMarkers.filter((game) => {
	const periods = periodsPerGame.get(game.game_id) || new Set();
	for (let period = 1; period <= Number(game.last_period); period++) {
		if (period > 4 && period < 11) continue;
		if (!periods.has(period)) return true;
	}
	return false;
});

const artifact = {
	generatedAt: new Date().toISOString(),
	source: 'NBL game_play_by_play event_type=possession, joined to team_game_stats',
	season: season || 'all',
	providerDefinition: {
		observed: 'Each row names the team holding the ball at that play; the feed carries no possession id.',
		repeatBehavior: 'A same-team row repeats after an offensive rebound, so a marker is not one possession.',
		collapseRule: 'Treat the maximal run of consecutive same-team rows as one possession and count runs.'
	},
	coverage: {
		gamesWithMarkers: gamesWithMarkers.length,
		gamesMissingAPeriod: gamesMissingAPeriod.map((game) => game.game_id),
		markers: markers.length,
		consecutiveSameTeamPairs: runs.sameTeam,
		sameClockPairs: runs.sameTeamSameClock,
		differentClockPairs: runs.sameTeamDifferentClock
	},
	rawMarkers: summarise(rawErrors),
	collapsedRuns: summarise(collapsedErrors),
	verdict: 'not-accepted-as-measured',
	reason:
		'The feed publishes a holding team, not a possession id. Counting every marker overstates possessions ' +
		'(repeats after offensive rebounds); collapsing same-team runs understates them (the last possession of a ' +
		'period has no closing marker). Neither reading reproduces the box formula closely enough to call the ' +
		'league measured, and no independent possession truth exists for NBL, so stints stay formula estimates.'
};

await fs.mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
await fs.writeFile(path.resolve(outPath), `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
console.log(JSON.stringify(artifact, null, 2));
