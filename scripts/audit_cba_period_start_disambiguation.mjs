#!/usr/bin/env node
// Read-only diagnostic: can box plus/minus + upTime pin CBA period starts?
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
		points: Number(row.points),
	}));
	return { home: read(payload?.homeCounts), away: read(payload?.visitingCounts) };
}

/**
 * Builds a chronological timeline per period with both substitutions and score deltas.
 * @param {any[]} rows
 * @param {Map<string, Array<{side: string, playerId: string}>>} playerInfo
 */
function readTimeline(rows, playerInfo) {
	/** @type {Map<number, Array<any>>} */
	const timeline = new Map();
	let unresolved = 0;
	let prevHome = 0, prevAway = 0;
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
			list.push({ kind: 'sub', secs, side: inInfo.side, inId: inInfo.playerId, outId: outInfo.playerId });
		}
		const home = Number(row.homeScore);
		const away = Number(row.visitorScore);
		if (Number.isFinite(home) && Number.isFinite(away)) {
			if (home !== prevHome || away !== prevAway) {
				list.push({ kind: 'score', secs, homeDelta: home - prevHome, awayDelta: away - prevAway });
				prevHome = home; prevAway = away;
			}
		}
	}
	return { timeline, unresolved };
}

/**
 * Simulates one side's period for a candidate start five.
 * @param {string[]|null} start null to read the score deltas only
 * @param {any[]} events
 * @param {number} periodLength
 * @param {'home'|'away'} side
 * @param {Map<string, number>} index
 * @param {string[]} rosterIds
 * @returns {{t: Int32Array, m: Int32Array}|null}
 */
function simulate(start, events, periodLength, side, index, rosterIds) {
	const t = new Int32Array(rosterIds.length);
	const m = new Int32Array(rosterIds.length);
	const lineup = new Set(start || []);
	let clock = periodLength;
	for (const event of events) {
		const elapsed = clock - event.secs;
		if (elapsed < 0) return null;
		for (const id of lineup) t[index.get(id)] += elapsed;
		clock = event.secs;
		if (event.kind === 'sub') {
			if (!start) continue;
			if (event.side !== side) continue;
			if (!lineup.has(event.outId) || lineup.has(event.inId)) return null;
			lineup.delete(event.outId);
			lineup.add(event.inId);
			continue;
		}
		const own = side === 'home' ? event.homeDelta : event.awayDelta;
		const opp = side === 'home' ? event.awayDelta : event.homeDelta;
		for (const id of lineup) m[index.get(id)] += own - opp;
	}
	const trailing = clock;
	for (const id of lineup) t[index.get(id)] += trailing;
	return { t, m };
}

/**
 * Counts up to two period-start combinations matching both targets.
 * @param {Array<Array<{t:Int32Array,m:Int32Array,start:string[]}>>} periods
 * @param {number[]} targetT
 * @param {number[]} targetM
 */
function solve(periods, targetT, targetM, useM = true, tolT = 0, tolM = 0) {
	const p = periods.length;
	const n = targetT.length;
	if (p === 0) {
		return targetT.every((v) => v === 0) && targetM.every((v) => v === 0)
			? { count: 1, sampled: [] } : { count: 0, sampled: [] };
	}
	const minT = Array.from({ length: p + 1 }, () => new Int32Array(n));
	const maxT = Array.from({ length: p + 1 }, () => new Int32Array(n));
	for (let i = p - 1; i >= 0; i--) {
		for (let k = 0; k < n; k++) {
			let lo = Infinity, hi = -Infinity;
			for (const c of periods[i]) { if (c.t[k] < lo) lo = c.t[k]; if (c.t[k] > hi) hi = c.t[k]; }
			minT[i][k] = minT[i + 1][k] + (lo === Infinity ? 0 : lo);
			maxT[i][k] = maxT[i + 1][k] + (hi === -Infinity ? 0 : hi);
		}
	}
	let count = 0;
	const sampled = [];
	const chosen = [];
	const rec = (i, remT, remM) => {
		if (count >= 2) return;
		if (i === p) {
			if (remT.every((v) => Math.abs(v) <= tolT) && (!useM || remM.every((v) => Math.abs(v) <= tolM))) {
				count++;
				if (sampled.length < 2) sampled.push(chosen.map((c) => c.start));
			}
			return;
		}
		for (const c of periods[i]) {
			const nextT = Int32Array.from(remT);
			const nextM = Int32Array.from(remM);
			let ok = true;
			for (let k = 0; k < n; k++) {
				nextT[k] -= c.t[k];
				nextM[k] -= c.m[k];
				if (nextT[k] < minT[i + 1][k] - tolT || nextT[k] > maxT[i + 1][k] + tolT) { ok = false; break; }
				if (!useM) nextM[k] = 0;
			}
			if (!ok) continue;
			chosen.push(c);
			rec(i + 1, nextT, nextM);
			chosen.pop();
			if (count >= 2) return;
		}
	};
	rec(0, Int32Array.from(targetT), Int32Array.from(targetM));
	return { count, sampled };
}

const TOL_M = Number(process.env.TOL_M || 2);
const TOL_T = Number(process.env.TOL_T || 5);
const databasePath = path.resolve('data/SQL/CBA.sqlite');
const db = new DatabaseSync(databasePath, { readOnly: true });
const games = db.prepare(`
	SELECT id, season_id, home_score, away_score FROM games g
	WHERE game_state='final'
	AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=g.id)
	ORDER BY season_id, id
`).all();
db.close();

const stats = {
	toleranceSeconds: TOL_T,
	tolerancePlusMinus: TOL_M,
	games: games.length,
	parsed: 0,
	seeded: 0,
	unresolvedGames: 0,
	unresolvedRows: 0,
	upTimeUnique: 0,
	upTimeMulti: 0,
	upTimeNone: 0,
	scoreComplete: 0,
	pmSumsMatch: 0,
	multiToUnique: 0,
	multiToMulti: 0,
	multiToNone: 0,
	uniqueToUnique: 0,
	uniqueToNone: 0,
	noneToNone: 0,
	pmUnique: 0,
	pmMulti: 0,
	pmNone: 0,
	pmSumMismatchExamples: [],
	uniqueToNoneExamples: [],
	multiToUniqueExamples: [],
	blockedFromUpTime: 0,
	examples: [],
};
for (const game of games) {
	const [, sid] = String(game.id).split('_');
	const pbpPath = path.resolve('data/raw/cba/pbp', String(game.season_id), `${game.id}.json`);
	const boxPath = path.resolve('data/raw/cba', String(game.season_id), 'payloads', `${sid}.json`);
	let pbp, box;
	try { pbp = JSON.parse(await fs.readFile(pbpPath, 'utf8')); } catch { continue; }
	try { box = JSON.parse(await fs.readFile(boxPath, 'utf8')); } catch { continue; }
	stats.parsed++;
	const roster = boxRoster(box);
	const homeStarter = roster.home.filter((p) => p.starter);
	const awayStarter = roster.away.filter((p) => p.starter);
	if (homeStarter.length !== 5 || awayStarter.length !== 5) continue;
	stats.seeded++;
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
	if (unresolved > 0) { stats.unresolvedGames++; stats.unresolvedRows += unresolved; continue; }
	let eventHome = 0, eventAway = 0;
	for (const events of timeline.values()) for (const event of events) {
		if (event.kind !== 'score') continue;
		eventHome += event.homeDelta; eventAway += event.awayDelta;
	}
	const scoreComplete = eventHome === Number(game.home_score) && eventAway === Number(game.away_score);
	if (scoreComplete) stats.scoreComplete++;
	const pmSumHome = roster.home.reduce((sum, p) => sum + (p.plusMinus || 0), 0);
	const pmSumAway = roster.away.reduce((sum, p) => sum + (p.plusMinus || 0), 0);
	const margin = Number(game.home_score) - Number(game.away_score);
	const pmSumsMatch = pmSumHome === 5 * margin && pmSumAway === -5 * margin;
	if (pmSumsMatch) stats.pmSumsMatch++; else if (stats.pmSumMismatchExamples.length < 5) stats.pmSumMismatchExamples.push({game: game.id, pmSumHome, pmSumAway, margin});
	const periods = [...timeline.keys()].sort((a, b) => a - b);
	const ids = [...roster.home.map((p) => p.id), ...roster.away.map((p) => p.id)];
	const index = new Map(ids.map((id, i) => [id, i]));
	const targetT = new Int32Array(ids.length);
	const targetM = new Int32Array(ids.length);
	for (const side of ['home', 'away']) {
		for (const p of roster[side]) {
			const i = index.get(p.id);
			targetT[i] = p.upTime;
			targetM[i] = p.plusMinus;
		}
	}
	// Fixed Q1 contributions.
	for (const [side, starters] of [['home', homeStarter], ['away', awayStarter]]) {
		const sim = simulate(starters.map((p) => p.id), timeline.get(1) || [], 600, side, index, ids);
		if (!sim) continue;
		for (let i = 0; i < ids.length; i++) { targetT[i] -= sim.t[i]; targetM[i] -= sim.m[i]; }
	}
	// Per-period candidates, separately for each side.
	const candidatesBySide = { home: [], away: [] };
	const periodLengths = new Map(periods.map((p) => [p, p <= 4 ? 600 : 300]));
	for (const period of periods) {
		if (period === 1) continue;
		const events = timeline.get(period) || [];
		for (const side of ['home', 'away']) {
			const rosterSide = roster[side].filter((p) => p.upTime > 0);
			const rosterIds = rosterSide.map((p) => p.id);
			const list = [];
			for (const combo of combinations(rosterIds, 5)) {
				const sim = simulate(combo, events, periodLengths.get(period), side, index, ids);
				if (!sim) continue;
				list.push({ start: combo, t: sim.t, m: sim.m });
			}
			candidatesBySide[side].push(list);
		}
	}
	// Solve each side separately.
	const solveSide = (side) => {
		const localIds = roster[side].map((p) => p.id);
		const localT = localIds.map((id) => targetT[index.get(id)]);
		const localM = localIds.map((id) => targetM[index.get(id)]);
		// Re-index candidate vectors into the side-local player order.
		const periodsForSide = candidatesBySide[side].map((list) => list.map((c) => {
			const t = new Int32Array(localIds.length);
			const m = new Int32Array(localIds.length);
			for (let i = 0; i < localIds.length; i++) {
				const global = index.get(localIds[i]);
				t[i] = c.t[global]; m[i] = c.m[global];
			}
			return { start: c.start, t, m };
		}));
		const tOnly = solve(periodsForSide, localT, new Int32Array(localIds.length), false, TOL_T);
		const both = solve(periodsForSide, localT, localM, true, TOL_T, TOL_M);
		let tOnlyResidual = null;
		if (tOnly.count === 1) {
			const totalM = new Int32Array(localIds.length);
			for (let i = 0; i < periodsForSide.length; i++) {
				const wanted = tOnly.sampled[0][i];
				const match = periodsForSide[i].find((c) => c.start.length === wanted.length && c.start.every((id, k) => id === wanted[k]));
				if (!match) { tOnlyResidual = null; break; }
				for (let k = 0; k < localIds.length; k++) totalM[k] += match.m[k];
			}
			if (tOnlyResidual !== null || tOnly.count === 1) {
				tOnlyResidual = localM.map((v, k) => v - totalM[k]);
			}
		}
		return { tOnly, both, tOnlyResidual };
	};
	const home = solveSide('home');
	const away = solveSide('away');
	const up = home.tOnly.count === 0 || away.tOnly.count === 0 ? 'none'
		: (home.tOnly.count > 1 || away.tOnly.count > 1) ? 'multi' : 'unique';
	if (up === 'unique') stats.upTimeUnique++;
	else if (up === 'multi') stats.upTimeMulti++;
	else stats.upTimeNone++;
	if (up !== 'unique') stats.blockedFromUpTime++;
	const pm = (home.both.count === 0 || away.both.count === 0) ? 'none'
		: (home.both.count > 1 || away.both.count > 1) ? 'multi' : 'unique';
	if (pm === 'unique') stats.pmUnique++;
	else if (pm === 'multi') stats.pmMulti++;
	else stats.pmNone++;
	if (up === 'multi' && pm === 'unique') { stats.multiToUnique++; if (stats.multiToUniqueExamples.length < 5) stats.multiToUniqueExamples.push({game: game.id, upCounts: [home.tOnly.count, away.tOnly.count], bothCounts: [home.both.count, away.both.count], candidates: [candidatesBySide.home.map(x=>x.length), candidatesBySide.away.map(x=>x.length)], starts: home.both.sampled?.[0] ? [home.both.sampled[0], away.both.sampled[0]] : null}); }
	else if (up === 'multi' && pm === 'multi') stats.multiToMulti++;
	else if (up === 'multi' && pm === 'none') stats.multiToNone++;
	else if (up === 'unique' && pm === 'unique') stats.uniqueToUnique++;
	else if (up === 'unique' && pm === 'none') { stats.uniqueToNone++; if (stats.uniqueToNoneExamples.length < 5) stats.uniqueToNoneExamples.push({game: game.id, residuals: [home.tOnlyResidual, away.tOnlyResidual], upCounts: [home.tOnly.count, away.tOnly.count]}); }
	else if (up === 'none') stats.noneToNone++;
	if (stats.parsed % 25 === 0) console.error(JSON.stringify({parsed: stats.parsed, upTimeUnique: stats.upTimeUnique, upTimeMulti: stats.upTimeMulti, upTimeNone: stats.upTimeNone, pmUnique: stats.pmUnique, pmMulti: stats.pmMulti, pmNone: stats.pmNone}));

}
console.log(JSON.stringify(stats, null, 2));
