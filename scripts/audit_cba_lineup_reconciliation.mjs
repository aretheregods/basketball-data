#!/usr/bin/env node
/**
 * Tests whether a CBA four- or six-player lineup can be reconciled to a five from
 * the period substitution log without inventing identity.
 *
 * The test is deliberately narrow: a non-five stint is reconciled only when the
 * provider's own SUB log names exactly one player inside the stint window that
 * turns the recorded lineup into five players. For a six-player lineup the named
 * player must be leaving (``player_id``); for a four-player lineup the named
 * player must be entering (``secondary_player_id``). The split clock is the
 * event's own clock, never a guessed one, and the resulting five is checked
 * against the game roster. One matching event is a provider-explained
 * transition; two or more is ambiguous; none is unresolved and is reported as
 * such rather than repaired.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_DATABASE = path.join('data', 'SQL', 'CBA.sqlite');

function parseClock(value) {
	if (value === null || value === undefined) return null;
	const text = String(value).trim();
	if (!text) return null;
	const parts = text.split(':');
	if (parts.length === 2) {
		const minutes = Number(parts[0]);
		const seconds = Number(parts[1]);
		return Number.isFinite(minutes) && Number.isFinite(seconds)
			? minutes * 60 + seconds
			: null;
	}
	if (parts.length === 3) {
		const minutes = Number(parts[0]);
		const seconds = Number(parts[1]);
		const hundredths = Number(parts[2]);
		return [minutes, seconds, hundredths].every(Number.isFinite)
			? minutes * 60 + seconds + hundredths / 100
			: null;
	}
	const numeric = Number(text);
	return Number.isFinite(numeric) ? numeric : null;
}

function parseLineup(value) {
	if (value === null || value === undefined) return [];
	try {
		const parsed = JSON.parse(String(value));
		return Array.isArray(parsed) ? parsed.map(String) : [];
	} catch {
		return [];
	}
}

function seconds(value) {
	const numeric = Number(value);
	return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function emptyBucket() {
	return { sides: 0, seconds: 0, examples: [] };
}

/**
 * Runs the read-only reconciliation audit.
 *
 * @param {string} databasePath - League SQLite catalog.
 * @returns {object} Counts by reconciliation outcome and the examples.
 */
export function auditCbaLineupReconciliation(databasePath = DEFAULT_DATABASE) {
	const database = new DatabaseSync(databasePath, { readOnly: true });
	let stints;
	let subs;
	let rosters;
	let games;
	try {
		games = database.prepare(
			`SELECT id AS game_id, season_id AS season, home_team_id, away_team_id
			 FROM games WHERE game_state = 'final'`,
		).all();
		stints = database.prepare(
			`SELECT s.stint_id, s.game_id, s.period, s.start_clock, s.end_clock,
			        s.duration_seconds, s.home_lineup_hash, s.away_lineup_hash
			 FROM game_stints s
			 JOIN games g ON g.id = s.game_id
			 WHERE g.game_state = 'final' AND s.duration_seconds > 0`,
		).all();
		subs = database.prepare(
			`SELECT p.game_id, p.period, p.clock, p.team_id, p.player_id,
			        p.secondary_player_id
			 FROM game_play_by_play p
			 WHERE p.event_type = 'SUB'`,
		).all();
		rosters = database.prepare(
			`SELECT CAST(p.game_id AS TEXT) AS game_id, CAST(p.team_id AS TEXT) AS team_id,
			        CAST(p.player_id AS TEXT) AS player_id
			 FROM player_game_stats p`,
		).all();
	} finally {
		database.close();
	}

	const gameTeams = new Map();
	for (const game of games) {
		gameTeams.set(String(game.game_id), {
			season: String(game.season),
			home: String(game.home_team_id),
			away: String(game.away_team_id),
		});
	}
	const rosterByGameTeam = new Map();
	for (const row of rosters) {
		const key = `${row.game_id}|${row.team_id}`;
		if (!rosterByGameTeam.has(key)) rosterByGameTeam.set(key, new Set());
		rosterByGameTeam.get(key).add(String(row.player_id));
	}
	const subsByGameTeamPeriod = new Map();
	for (const row of subs) {
		if (!row.team_id) continue;
		const key = `${row.game_id}|${row.team_id}|${row.period}`;
		if (!subsByGameTeamPeriod.has(key)) subsByGameTeamPeriod.set(key, []);
		subsByGameTeamPeriod.get(key).push({
			clock: parseClock(row.clock),
			out: row.player_id === null || row.player_id === undefined ? '' : String(row.player_id),
			in: row.secondary_player_id === null || row.secondary_player_id === undefined
				? '' : String(row.secondary_player_id),
		});
	}

	const outcomes = {
		sixPlayer: { reconciled: emptyBucket(), ambiguous: emptyBucket(), unresolved: emptyBucket() },
		fourPlayer: { reconciled: emptyBucket(), ambiguous: emptyBucket(), unresolved: emptyBucket() },
	};
	const otherSizes = new Map();
	const gamesInvolved = new Set();
	let nonFiveSides = 0;
	let fiveSides = 0;
	let durationSeconds = 0;
	for (const stint of stints) {
		const game = gameTeams.get(String(stint.game_id));
		if (!game) continue;
		const start = parseClock(stint.start_clock);
		const end = parseClock(stint.end_clock);
		if (start === null || end === null) continue;
		durationSeconds += seconds(stint.duration_seconds);
		for (const side of ['home', 'away']) {
			const lineup = parseLineup(
				side === 'home' ? stint.home_lineup_hash : stint.away_lineup_hash,
			);
			const teamId = game[side];
			if (lineup.length === 5) {
				fiveSides += 1;
				continue;
			}
			nonFiveSides += 1;
			gamesInvolved.add(String(stint.game_id));
			if (lineup.length !== 4 && lineup.length !== 6) {
				const key = `${lineup.length}`;
				otherSizes.set(key, (otherSizes.get(key) || 0) + 1);
				continue;
			}
			const roster = rosterByGameTeam.get(`${stint.game_id}|${teamId}`) || new Set();
			const events = subsByGameTeamPeriod.get(
				`${stint.game_id}|${teamId}|${stint.period}`,
			) || [];
			const recorded = new Set(lineup);
			const candidates = [];
			for (const event of events) {
				if (event.clock === null) continue;
				// A snapshot is taken before any substitution at its own clock, so an
				// event on the boundary does not explain this stint's lineup.
				if (!(event.clock < start && event.clock > end)) continue;
				if (lineup.length === 6) {
					if (!event.out || !recorded.has(event.out)) continue;
					const candidate = new Set(recorded);
					candidate.delete(event.out);
					if (candidate.size !== 5) continue;
					if (![...candidate].every(player => roster.has(player))) continue;
					candidates.push({ clock: event.clock, clockText: String(event.clock), player: event.out, candidate });
				} else {
					if (!event.in || recorded.has(event.in)) continue;
					if (!roster.has(event.in)) continue;
					const candidate = new Set(recorded);
					candidate.add(event.in);
					if (candidate.size !== 5) continue;
					candidates.push({ clock: event.clock, clockText: String(event.clock), player: event.in, candidate });
				}
			}
			const label = lineup.length === 6 ? 'sixPlayer' : 'fourPlayer';
			const bucket = candidates.length === 1
				? outcomes[label].reconciled
				: candidates.length === 0
					? outcomes[label].unresolved
					: outcomes[label].ambiguous;
			const stintSeconds = seconds(stint.duration_seconds);
			bucket.sides += 1;
			bucket.seconds += stintSeconds;
			if (bucket.examples.length < 8) {
				bucket.examples.push({
					gameId: String(stint.game_id),
					season: game.season,
					stintId: String(stint.stint_id),
					side,
					period: Number(stint.period),
					startClock: String(stint.start_clock),
					endClock: String(stint.end_clock),
					seconds: stintSeconds,
					lineupSize: lineup.length,
					candidateEvents: candidates.length,
					splitClock: candidates.length === 1 ? candidates[0].clockText : null,
					namedPlayer: candidates.length === 1 ? candidates[0].player : null,
				});
			}
		}
	}

	const share = (bucket) => (nonFiveSides === 0 ? 0 : Number((bucket.sides / nonFiveSides).toFixed(6)));
	const secondShare = (bucket) => (durationSeconds === 0
		? 0 : Number((bucket.seconds / durationSeconds).toFixed(6)));
	for (const label of Object.keys(outcomes)) {
		for (const bucket of Object.values(outcomes[label])) {
			bucket.shareOfNonFiveSides = share(bucket);
			bucket.shareOfStintSeconds = secondShare(bucket);
		}
	}
	return {
		available: true,
		database: databasePath,
		generatedAt: new Date().toISOString(),
		gameSecondsPerSide: 2400,
		interpretation: (
			'A side is reconciled only when the provider SUB log names one player inside '
			+ 'the stint window that turns the recorded lineup into five roster-valid '
			+ 'players. The split clock is the event clock and the identity is the named '
			+ 'provider actor, so nothing is invented. Two or more matching events are '
			+ 'ambiguous and none is unresolved; neither is repaired.'
		),
		stints: stints.length,
		fiveSides,
		nonFiveSides,
		gamesWithNonFiveSides: gamesInvolved.size,
		liveStintSeconds: Math.round(durationSeconds * 1000) / 1000,
		outcomes,
		otherSizes: Object.fromEntries(
			[...otherSizes.entries()].sort((a, b) => b[1] - a[1]),
		),
	};
}

function main() {
	const args = process.argv.slice(2);
	let databasePath = DEFAULT_DATABASE;
	let jsonPath = '';
	for (let index = 0; index < args.length; index += 1) {
		if (args[index] === '--database') databasePath = args[index + 1];
		else if (args[index] === '--json') jsonPath = args[index + 1];
	}
	const report = auditCbaLineupReconciliation(databasePath);
	const text = JSON.stringify(report, null, 2);
	if (jsonPath) fs.writeFileSync(jsonPath, `${text}\n`);
	console.log(text);
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
	main();
}
