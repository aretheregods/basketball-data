#!/usr/bin/env node
// Read-only diagnostic: for the CBA games where no period-start five satisfies the box
// `upTime`, name the substitution rows that block the replay.
//
// The period-start reconstruction enumerates every five-player subset of the side's box
// roster, replays that period's own substitutions, and keeps the subsets the log accepts.
// When no subset matches `upTime`, the cause is one of two feed defects:
//   1. every candidate is rejected at the same swap (an entering player is already on
//      court, or a leaving player is not), which means that row names the wrong actor;
//   2. a subset replays cleanly but its seconds vector misses `upTime`, which means the
//      log omits a substitution (a player with box minutes never enters or never leaves).
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	classifyCbaText,
	parseCbaClockToSeconds,
	resolveCbaRosterPlayer,
} from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';

/** @param {string[]} values @param {number} k @returns {Generator<string[]>} */
function* combinations(values, k) {
	const indices = Array.from({ length: k }, (_, i) => i);
	if (k > values.length) return;
	while (true) {
		yield indices.map((i) => values[i]);
		let i = k - 1;
		while (i >= 0 && indices[i] === i + values.length - k) i--;
		if (i < 0) return;
		indices[i]++;
		for (let j = i + 1; j < k; j++) indices[j] = indices[j - 1] + 1;
	}
}

/** @param {any} payload */
function boxRoster(payload) {
	const read = (rows) => (Array.isArray(rows) ? rows : []).filter(
		(row) => row && row.playerId !== null && row.playerId !== undefined && String(row.playerId).trim() !== ''
	).map((row) => ({
		id: String(row.playerId),
		name: String(row.cnAlias ?? '').trim(),
		starter: Number(row.gameStart) === 1,
		upTime: Number(row.upTime),
		plusMinus: Number(row.plusMinus),
	}));
	return { home: read(payload?.homeCounts), away: read(payload?.visitingCounts) };
}

/**
 * @description Builds one chronological period timeline with both substitutions and score deltas.
 * @param {any[]} rows - Raw PBP rows
 * @param {Map<string, Array<{side: string, playerId: string}>>} playerInfo - Roster aliases
 * @returns {{timeline: Map<number, Array<Record<string, any>>>, unresolved: number}}
 */
function readTimeline(rows, playerInfo) {
	/** @type {Map<number, Array<Record<string, any>>>} */
	const timeline = new Map();
	let unresolved = 0;
	let prevHome = 0;
	let prevAway = 0;
	for (const row of rows) {
		if (!row || typeof row !== 'object') continue;
		const period = Number.parseInt(row.quarterNum, 10) || 1;
		const secs = parseCbaClockToSeconds(row.minutes, row.seconds);
		const side = Number(row.type) === 2 ? 'away' : 'home';
		const known = Array.isArray(row.playerCNNames)
			? row.playerCNNames.filter((n) => n !== null && n !== undefined).map(String)
			: [];
		if (!timeline.has(period)) timeline.set(period, []);
		const list = timeline.get(period);
		for (const seg of classifyCbaText(row.textualFormat, known)) {
			if (seg.action !== 'SUB') continue;
			const inInfo = resolveCbaRosterPlayer(seg.player, side, playerInfo, known.includes(String(seg.player)));
			const outInfo = resolveCbaRosterPlayer(seg.secondary, inInfo?.side ?? side, playerInfo, known.includes(String(seg.secondary)));
			if (!inInfo || !outInfo) { unresolved++; continue; }
			list.push({
				kind: 'sub', secs, side: inInfo.side, inId: inInfo.playerId, outId: outInfo.playerId,
				description: String(row.textualFormat ?? '').trim(),
			});
		}
		const homeScore = Number(row.homeScore);
		const awayScore = Number(row.visitorScore);
		if (Number.isFinite(homeScore) && Number.isFinite(awayScore)) {
			if (homeScore !== prevHome || awayScore !== prevAway) {
				list.push({
					kind: 'score', secs,
					homeDelta: homeScore - prevHome, awayDelta: awayScore - prevAway,
				});
				prevHome = homeScore;
				prevAway = awayScore;
			}
		}
	}
	return { timeline, unresolved };
}

/**
 * @description Simulates one side's period for a candidate start five.
 * @param {string[]} start - Candidate five at the period tip
 * @param {Array<Record<string, any>>} events - Period timeline
 * @param {number} periodLength - 600 regulation, 300 overtime
 * @param {'home'|'away'} side - Side being simulated
 * @param {Map<string, number>} index - Player id to local slot
 * @returns {{seconds: Int32Array, points: Int32Array, failure: Record<string, any>|null}|null} Simulation, or the rejecting swap
 */
function simulate(start, events, periodLength, side, index) {
	const seconds = new Int32Array(index.size);
	const points = new Int32Array(index.size);
	const lineup = new Set(start);
	let clock = periodLength;
	for (const event of events) {
		const elapsed = clock - event.secs;
		if (elapsed < 0) return null;
		for (const id of lineup) seconds[index.get(id)] += elapsed;
		clock = event.secs;
		if (event.kind === 'sub') {
			if (event.side !== side) continue;
			if (!lineup.has(event.outId)) {
				return { seconds, points, failure: { secs: event.secs, description: event.description, reason: 'out-not-on-court', inId: event.inId, outId: event.outId } };
			}
			if (lineup.has(event.inId)) {
				return { seconds, points, failure: { secs: event.secs, description: event.description, reason: 'in-already-on-court', inId: event.inId, outId: event.outId } };
			}
			lineup.delete(event.outId);
			lineup.add(event.inId);
			continue;
		}
		const own = side === 'home' ? event.homeDelta : event.awayDelta;
		const opp = side === 'home' ? event.awayDelta : event.homeDelta;
		for (const id of lineup) points[index.get(id)] += own - opp;
	}
	for (const id of lineup) seconds[index.get(id)] += clock;
	return { seconds, points, failure: null };
}

/**
 * @description Counts up to two assignments whose seconds and points match the targets.
 * @param {Array<Array<{seconds: Int32Array, points: Int32Array}>>} periodCandidates
 * @param {Int32Array} targetSeconds
 * @param {Int32Array} targetPoints
 * @param {number} toleranceSeconds
 * @param {number} tolerancePoints
 * @returns {number} Number of matching assignments (capped at 2)
 */
function solve(periodCandidates, targetSeconds, targetPoints, toleranceSeconds, tolerancePoints) {
	const periodCount = periodCandidates.length;
	const playerCount = targetSeconds.length;
	if (periodCount === 0) {
		return targetSeconds.every((v) => v === 0) && targetPoints.every((v) => v === 0) ? 1 : 0;
	}
	const visit = (i, remainingSeconds, remainingPoints) => {
		if (i === periodCount) {
			return remainingSeconds.every((v) => Math.abs(v) <= toleranceSeconds)
				&& remainingPoints.every((v) => Math.abs(v) <= tolerancePoints) ? 1 : 0;
		}
		let total = 0;
		for (const candidate of periodCandidates[i]) {
			const nextSeconds = Int32Array.from(remainingSeconds);
			const nextPoints = Int32Array.from(remainingPoints);
			let possible = true;
			for (let k = 0; k < playerCount; k++) {
				nextSeconds[k] -= candidate.seconds[k];
				nextPoints[k] -= candidate.points[k];
				if (Math.abs(nextSeconds[k]) > 20 * 600) { possible = false; break; }
			}
			if (!possible) continue;
			total += visit(i + 1, nextSeconds, nextPoints);
			if (total >= 2) return 2;
		}
		return total;
	};
	return visit(0, Int32Array.from(targetSeconds), Int32Array.from(targetPoints));
}

const TOL_SECONDS = 5;
const TOL_POINTS = 2;
const databasePath = path.resolve('data/SQL/CBA.sqlite');
const db = new DatabaseSync(databasePath, { readOnly: true });
const games = db.prepare(`
	SELECT id, season_id, home_score, away_score FROM games g
	WHERE game_state='final'
	AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=g.id)
	ORDER BY season_id, id
`).all();
db.close();

const gamesById = new Map();
for (const game of games) {
	const [, sid] = String(game.id).split('_');
	const pbpPath = path.resolve('data/raw/cba/pbp', String(game.season_id), `${game.id}.json`);
	const boxPath = path.resolve('data/raw/cba', String(game.season_id), 'payloads', `${sid}.json`);
	let pbp, box;
	try { pbp = JSON.parse(await fs.readFile(pbpPath, 'utf8')); } catch { continue; }
	try { box = JSON.parse(await fs.readFile(boxPath, 'utf8')); } catch { continue; }
	const roster = boxRoster(box);
	if (roster.home.filter((p) => p.starter).length !== 5 || roster.away.filter((p) => p.starter).length !== 5) continue;
	const playerInfo = new Map();
	for (const side of ['home', 'away']) {
		for (const p of roster[side]) {
			if (!p.name) continue;
			const list = playerInfo.get(p.name) || [];
			list.push({ side, playerId: p.id });
			playerInfo.set(p.name, list);
		}
	}
	const { timeline, unresolved } = readTimeline(pbp.events || [], playerInfo);
	if (unresolved > 0) continue;
	gamesById.set(String(game.id), { game, roster, timeline });
}

const report = {
	generatedAt: new Date().toISOString(),
	source: 'basketball-data/data/SQL/CBA.sqlite',
	tolerances: { seconds: TOL_SECONDS, points: TOL_POINTS },
	cohort: { games: gamesById.size },
	unsatisfiableGames: 0,
	unsatisfiablePeriodSides: 0,
	patterns: {
		noReplayableFive: 0,
		noUpTimeMatch: 0,
	},
	suspects: [],
	games: [],
};

let inspected = 0;
for (const [gameId, context] of gamesById) {
	inspected++;
	if (inspected % 25 === 0) console.error(JSON.stringify({ inspected, unsatGames: report.unsatisfiableGames }));
	const { roster, timeline } = context;
	const periods = [...timeline.keys()].sort((a, b) => a - b);
	const ids = [...roster.home.map((p) => p.id), ...roster.away.map((p) => p.id)];
	const index = new Map(ids.map((id, i) => [id, i]));
	const periodLength = (period) => (period <= 4 ? 600 : 300);
	/** @type {Array<{side: string, period: number, detail: Record<string, any>}>} */
	const failures = [];
	for (const side of ['home', 'away']) {
		const starters = roster[side].filter((p) => p.starter).map((p) => p.id);
		const localIds = roster[side].map((p) => p.id);
		const localIndex = new Map(localIds.map((id, i) => [id, i]));
		const targetSeconds = Int32Array.from(localIds.map((id) => {
			const player = roster[side].find((p) => p.id === id);
			return Math.round(player?.upTime ?? 0);
		}));
		const targetPoints = Int32Array.from(localIds.map((id) => {
			const player = roster[side].find((p) => p.id === id);
			return Math.round(player?.plusMinus ?? 0);
		}));
		const firstPeriod = simulate(starters, timeline.get(1) || [], 600, side, localIndex);
		if (!firstPeriod) {
			// The fixed first-period five itself rejects a swap: the defect starts in Q1.
			failures.push({ side, period: 1, detail: { kind: 'q1ReplayBroken', failure: firstPeriod.failure } });
			continue;
		}
		for (let i = 0; i < localIds.length; i++) {
			targetSeconds[i] -= firstPeriod.seconds[i];
			targetPoints[i] -= firstPeriod.points[i];
		}
		const later = periods.filter((p) => p > 1);
		const candidatesByPeriod = [];
		const periodDetails = [];
		for (const period of later) {
			const events = timeline.get(period) || [];
			const length = periodLength(period);
			const candidates = [];
			const failuresBySwap = [];
			let replayable = 0;
			const eligible = localIds.filter((id) => (roster[side].find((p) => p.id === id)?.upTime ?? 0) > 0);
			for (const start of combinations(eligible, 5)) {
				const simulated = simulate(start, events, length, side, localIndex);
				if (!simulated) continue;
				if (simulated.failure) {
					failuresBySwap.push(simulated.failure);
					continue;
				}
				replayable++;
				candidates.push({ seconds: simulated.seconds, points: simulated.points });
			}
			candidatesByPeriod.push(candidates);
			periodDetails.push({ period, replayable, failuresBySwap, candidates, events });
		}
		// Classify on upTime alone: the target set is the audit's `upTime-none` games, and
		// plus/minus is a comparator, never a reason to call the log replayable.
		const count = solve(candidatesByPeriod, targetSeconds, targetPoints, TOL_SECONDS, Number.MAX_SAFE_INTEGER);
		if (count > 0) continue;
		for (let i = 0; i < later.length; i++) {
			const detail = periodDetails[i];
			if (detail.candidates.length === 0) {
				report.patterns.noReplayableFive++;
				const firstFailure = detail.failuresBySwap[0] ?? null;
				failures.push({
					side,
					period: detail.period,
					detail: {
						kind: 'noReplayableFive',
						swapRows: detail.failuresBySwap.length > 0
							? [...new Set(detail.failuresBySwap.map((failure) => `${failure.description}|${failure.reason}`))].slice(0, 3)
							: [],
						firstFailure,
					},
				});
				continue;
			}
			// Candidates replay cleanly: compare their seconds with the box upTime and
			// name the players whose minutes cannot be produced from the log.
			const boxSeconds = localIds.map((id) => Math.round(roster[side].find((p) => p.id === id)?.upTime ?? 0));
			// A player is only a suspect when no replayable candidate can give him his box
			// period minutes: the minimum gap is what the log cannot close.
			const subBalance = new Map();
			for (const event of detail.events) {
				if (event.kind !== 'sub' || event.side !== side) continue;
				const entering = subBalance.get(event.inId) || { in: 0, out: 0 };
				entering.in++;
				subBalance.set(event.inId, entering);
				const leaving = subBalance.get(event.outId) || { in: 0, out: 0 };
				leaving.out++;
				subBalance.set(event.outId, leaving);
			}
			const players = [];
			for (let k = 0; k < localIds.length; k++) {
				const expected = boxSeconds[k] - targetSeconds[k];
				let closest = Infinity;
				for (const candidate of detail.candidates) {
					const gap = Math.abs(expected - candidate.seconds[k]);
					if (gap < closest) closest = gap;
				}
				if (closest <= TOL_SECONDS) continue;
				const balance = subBalance.get(localIds[k]) || { in: 0, out: 0 };
				players.push({
					playerId: localIds[k], expected, closestGap: closest,
					inCount: balance.in, outCount: balance.out,
				});
			}
			const bestGap = players.reduce((sum, player) => sum + player.closestGap, 0);
			report.patterns.noUpTimeMatch++;
			failures.push({
				side,
				period: detail.period,
				detail: {
					kind: 'noUpTimeMatch',
					candidates: detail.candidates.length,
					bestGap,
					players,
				},
			});
		}
	}
	if (failures.length === 0) continue;
	report.unsatisfiableGames++;
	report.unsatisfiablePeriodSides += failures.length;
	report.games.push({ game: gameId, failures });
	for (const failure of failures) {
		for (const swapRow of failure.detail?.swapRows ?? []) report.suspects.push({ game: gameId, side: failure.side, period: failure.period, row: swapRow });
	}
}

const reportPath = process.argv[2] || `docs/analysis-audits/cba-missing-substitutions-${new Date().toISOString().slice(0, 10)}.json`;
await fs.mkdir(path.dirname(path.resolve(reportPath)), { recursive: true });
await fs.writeFile(path.resolve(reportPath), JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify({
	report: reportPath,
	cohort: report.cohort.games,
	unsatisfiableGames: report.unsatisfiableGames,
	unsatisfiablePeriodSides: report.unsatisfiablePeriodSides,
	patterns: report.patterns,
}, null, 2));
