#!/usr/bin/env node
// Read-only diagnostic: attributes each CBA game that misses the Gate C exposure bar.
//
// The gate counts only positive-duration five-player stints (see `_exposure_coverage`
// in src/core/rapm.py), so a blocked game loses five-on-five seconds either because a
// substitution row cannot be applied (the entering or leaving player is not on the
// game's box roster) or because the box score's exact `upTime`/`plusMinus` targets do
// not select a unique period-start five. Those two causes are disjoint here: a game with
// any unresolved substitution actor is classed `missingPlayerRows`, otherwise the
// period-start resolver decides, and only a game that resolves cleanly is `shortFiveTime`.
// No database or capture is written.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
	classifyCbaText,
	parseCbaClockToSeconds,
	resolveCbaPeriodStartLineups,
	resolveCbaRosterPlayer,
} from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';

/** Regulation live seconds; the gate's own denominator. */
const GAME_SECONDS = 2400;
/** The project's Gate C exposure bar (`MIN_EXPOSURE_COVERAGE`). */
const MIN_EXPOSURE_COVERAGE = 0.99;

/**
 * @description Builds the alias index the transformer uses to resolve substitution text.
 * @param {Array<Record<string, any>>} players - Normalized capture players, or box roster rows.
 * @returns {Map<string, Array<{side: 'home'|'away', playerId: string|null}>>} Alias -> candidates
 */
function buildAliasIndex(players) {
	const index = new Map();
	for (const player of Array.isArray(players) ? players : []) {
		const alias = String(player?.cnAlias ?? '');
		if (!alias) continue;
		const side = player.side === 'away' ? 'away' : 'home';
		const playerId = player.playerId !== null && player.playerId !== undefined && player.playerId !== ''
			? String(player.playerId) : null;
		const entries = index.get(alias) ?? [];
		entries.push({ side, playerId });
		index.set(alias, entries);
	}
	return index;
}

/**
 * @description Counts substitution rows whose entering or leaving actor does not resolve
 * to a box-roster player, which is what stops the transformer from applying the swap.
 * @param {Array<Record<string, any>>} rows - Raw capture rows.
 * @param {Map<string, Array<{side: 'home'|'away', playerId: string|null}>>} aliasIndex - Alias index.
 * @returns {{substitutionRows: number, unresolvedRows: number, unresolvedActors: number}} Counts
 */
function countMissingActors(rows, aliasIndex) {
	let substitutionRows = 0;
	let unresolvedRows = 0;
	let unresolvedActors = 0;
	for (const row of Array.isArray(rows) ? rows : []) {
		const known = Array.isArray(row?.playerCNNames)
			? row.playerCNNames.filter((n) => n !== null && n !== undefined).map(String) : [];
		const rowSide = Number(row?.type) === 2 ? 'away' : 'home';
		const segments = classifyCbaText(String(row?.textualFormat ?? ''), known);
		for (const segment of segments) {
			if (segment.action !== 'SUB') continue;
			substitutionRows += 1;
			const incoming = resolveCbaRosterPlayer(
				segment.player, rowSide, aliasIndex, known.includes(String(segment.player)),
			);
			const outgoing = resolveCbaRosterPlayer(
				segment.secondary, incoming?.side ?? rowSide, aliasIndex,
				known.includes(String(segment.secondary)),
			);
			const inMissing = !incoming || !incoming.playerId;
			const outMissing = !outgoing || !outgoing.playerId;
			if (inMissing) unresolvedActors += 1;
			if (outMissing) unresolvedActors += 1;
			if (inMissing || outMissing) unresolvedRows += 1;
		}
	}
	return { substitutionRows, unresolvedRows, unresolvedActors };
}

/**
 * @description Rebuilds the chronological per-period timeline the transformer feeds the
 * period-start resolver: substitutions plus score deltas, with named clock seconds.
 * @param {Array<Record<string, any>>} rows - Raw capture rows.
 * @param {Map<string, Array<{side: 'home'|'away', playerId: string|null}>>} aliasIndex - Alias index.
 * @returns {Map<number, Array<Record<string, any>>>} Period -> ordered events
 */
function buildEventsByPeriod(rows, aliasIndex) {
	/** @type {Map<number, Array<Record<string, any>>>} */
	const timeline = new Map();
	let previousHome = 0;
	let previousAway = 0;
	for (const row of Array.isArray(rows) ? rows : []) {
		const period = Number.parseInt(row?.quarterNum, 10) || 1;
		const secs = parseCbaClockToSeconds(row?.minutes, row?.seconds);
		const side = Number(row?.type) === 2 ? 'away' : 'home';
		const known = Array.isArray(row?.playerCNNames)
			? row.playerCNNames.filter((n) => n !== null && n !== undefined).map(String) : [];
		if (!timeline.has(period)) timeline.set(period, []);
		const events = timeline.get(period);
		for (const segment of classifyCbaText(String(row?.textualFormat ?? ''), known)) {
			if (segment.action !== 'SUB') continue;
			const incoming = resolveCbaRosterPlayer(
				segment.player, side, aliasIndex, known.includes(String(segment.player)),
			);
			const outgoing = resolveCbaRosterPlayer(
				segment.secondary, incoming?.side ?? side, aliasIndex,
				known.includes(String(segment.secondary)),
			);
			if (!incoming?.playerId || !outgoing?.playerId) continue;
			events.push({
				kind: 'sub', secs, side: incoming.side,
				inId: String(incoming.playerId), outId: String(outgoing.playerId),
			});
		}
		const home = Number(row?.homeScore);
		const away = Number(row?.visitorScore);
		if (Number.isFinite(home) && Number.isFinite(away)
			&& (home !== previousHome || away !== previousAway)) {
			events.push({
				kind: 'score', secs,
				homeDelta: home - previousHome, awayDelta: away - previousAway,
			});
			previousHome = home;
			previousAway = away;
		}
	}
	return timeline;
}

/**
 * @description Prepares one final game's five-player coverage and period-start evidence.
 * @param {{id: string, home_team_id: string, away_team_id: string}} game - Catalog game row.
 * @param {Array<Record<string, any>>} roster - Box roster rows for the game.
 * @param {string} rawDirectory - Immutable raw PBP capture directory.
 * @param {Map<string, number>} fiveSeconds - Per-game positive-duration five seconds.
 * @returns {Record<string, any>} Prepared evidence
 */
export function prepareCbaExposureGame(game, roster, rawDirectory, fiveSeconds) {
	const gameId = String(game.id);
	const seconds = fiveSeconds.get(gameId);
	const prepared = {
		gameId,
		fiveSeconds: seconds ?? null,
		coverage: seconds === undefined ? null : Math.min(seconds / GAME_SECONDS, 1),
		lostSeconds: seconds === undefined ? 0 : Math.max(0, MIN_EXPOSURE_COVERAGE * GAME_SECONDS - seconds),
		hasCapture: false,
		substitutionRows: 0,
		unresolvedRows: 0,
		unresolvedActors: 0,
		startersComplete: false,
		rosterComplete: false,
		targetsComplete: false,
		resolveInput: null,
	};
	if (seconds === undefined) return prepared;

	const capturePath = path.join(rawDirectory, `${gameId}.json`);
	prepared.hasCapture = fs.existsSync(capturePath);
	if (!prepared.hasCapture) return prepared;
	const capture = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
	const rows = Array.isArray(capture?.events) ? capture.events : [];
	const aliasIndex = buildAliasIndex(capture?.players);
	const missing = countMissingActors(rows, aliasIndex);
	prepared.substitutionRows = missing.substitutionRows;
	prepared.unresolvedRows = missing.unresolvedRows;
	prepared.unresolvedActors = missing.unresolvedActors;
	if (missing.unresolvedActors > 0) return prepared;

	const home = roster.filter((player) => player.teamId === String(game.home_team_id));
	const away = roster.filter((player) => player.teamId === String(game.away_team_id));
	const starters = {
		home: home.filter((player) => player.starter).map((player) => player.playerId),
		away: away.filter((player) => player.starter).map((player) => player.playerId),
	};
	prepared.startersComplete = starters.home.length === 5 && starters.away.length === 5
		&& new Set(starters.home).size === 5 && new Set(starters.away).size === 5;
	if (!prepared.startersComplete) return prepared;

	const sideRosters = {
		home: home.map((player) => player.playerId),
		away: away.map((player) => player.playerId),
	};
	prepared.rosterComplete = sideRosters.home.length >= 5 && sideRosters.away.length >= 5
		&& new Set(sideRosters.home).size === sideRosters.home.length
		&& new Set(sideRosters.away).size === sideRosters.away.length;
	if (!prepared.rosterComplete) return prepared;

	const upTimeByPlayer = new Map(roster.map((player) => [player.playerId, player.upTime]));
	const plusMinusByPlayer = new Map(roster.map((player) => [player.playerId, player.plusMinus]));
	prepared.targetsComplete = [...sideRosters.home, ...sideRosters.away].every(
		(playerId) => Number.isFinite(upTimeByPlayer.get(playerId))
			&& Number.isFinite(plusMinusByPlayer.get(playerId)),
	);
	if (!prepared.targetsComplete) return prepared;

	prepared.resolveInput = {
		periods: [...new Set(rows.map((row) => Number.parseInt(row?.quarterNum, 10) || 1))].sort((a, b) => a - b),
		eventsByPeriod: buildEventsByPeriod(rows, aliasIndex),
		starters,
		rosterBySide: sideRosters,
		upTimeByPlayer,
		plusMinusByPlayer,
	};
	return prepared;
}

/**
 * @description Loads every completed game's five time and prepares its evidence.
 * @param {DatabaseSync} db - Open read-only CBA archive.
 * @param {string} season - Catalog season to inspect.
 * @param {string} rawDirectory - Immutable raw PBP capture directory.
 * @returns {{gameSeconds: number, minimumCoverage: number, gamesWithFiveStints: number, passing: number, blocked: number, fiveSeconds: Map<string, number>, prepared: Array<Record<string, any>>}} Evidence
 */
export function collectCbaExposureGames(db, season, rawDirectory) {
	const gameRows = db.prepare(`
		SELECT id, home_team_id, away_team_id FROM games
		WHERE season_id = ? AND game_state = 'final'
			AND EXISTS (SELECT 1 FROM game_stints s WHERE s.game_id = games.id)
	`).all(season);
	const statsRows = db.prepare(`
		SELECT game_id, team_id, player_id, player_name, start_position, up_time, plus_minus
		FROM player_game_stats WHERE season = ?
	`).all(season);
	/** @type {Map<string, Array<Record<string, any>>>} */
	const rosterByGame = new Map();
	for (const row of statsRows) {
		const key = String(row.game_id);
		if (!rosterByGame.has(key)) rosterByGame.set(key, []);
		rosterByGame.get(key).push({
			playerId: String(row.player_id),
			playerName: String(row.player_name ?? ''),
			teamId: String(row.team_id),
			starter: String(row.start_position ?? '').trim().length > 0,
			upTime: Number(row.up_time),
			plusMinus: Number(row.plus_minus),
		});
	}

	const stints = db.prepare(`
		SELECT game_id, home_lineup_hash, away_lineup_hash, duration_seconds
		FROM game_stints WHERE game_id IN (
			SELECT id FROM games WHERE season_id = ? AND game_state = 'final'
		)
	`).all(season);
	/** @type {Map<string, number>} */
	const fiveSeconds = new Map();
	for (const stint of stints) {
		let home, away;
		try {
			home = JSON.parse(String(stint.home_lineup_hash));
			away = JSON.parse(String(stint.away_lineup_hash));
		} catch { continue; }
		const five = Array.isArray(home) && Array.isArray(away)
			&& home.length === 5 && away.length === 5
			&& new Set(home.map(String)).size === 5 && new Set(away.map(String)).size === 5;
		if (!five) continue;
		const duration = Number(stint.duration_seconds);
		if (!(duration > 0)) continue;
		const key = String(stint.game_id);
		fiveSeconds.set(key, (fiveSeconds.get(key) ?? 0) + duration);
	}

	const prepared = [];
	let passing = 0;
	let blocked = 0;
	for (const game of gameRows) {
		const evidence = prepareCbaExposureGame(game, rosterByGame.get(String(game.id)) ?? [], rawDirectory, fiveSeconds);
		if (evidence.coverage === null) continue;
		prepared.push(evidence);
		if (evidence.coverage >= MIN_EXPOSURE_COVERAGE) passing += 1;
		else blocked += 1;
	}
	return {
		gameSeconds: GAME_SECONDS,
		minimumCoverage: MIN_EXPOSURE_COVERAGE,
		gamesWithFiveStints: fiveSeconds.size,
		passing,
		blocked,
		fiveSeconds,
		prepared,
	};
}

/**
 * @description Attributes one blocked game's exposure shortfall to a single cause.
 * @param {Record<string, any>} evidence - Row from :func:`prepareCbaExposureGame`.
 * @returns {string} Bucket name
 */
export function classifyCbaExposureGame(evidence) {
	if (!evidence.hasCapture) return 'noCapture';
	if (evidence.unresolvedActors > 0) return 'missingPlayerRows';
	if (!evidence.startersComplete) return 'incompleteBoxStarters';
	if (!evidence.rosterComplete) return 'incompleteBoxRoster';
	if (!evidence.targetsComplete) return 'missingUpTimeRows';
	if (!evidence.resolveInput) return 'missingUpTimeRows';
	const resolved = resolveCbaPeriodStartLineups(evidence.resolveInput);
	return resolved ? 'shortFiveTime' : 'unresolvedBoxUpTimeTargets';
}

/**
 * @description Attributes each blocked game's exposure shortfall to one cause, per season.
 * @param {DatabaseSync} db - Open read-only CBA archive.
 * @param {string} season - Catalog season to inspect.
 * @param {string} rawDirectory - Immutable raw PBP capture directory.
 * @returns {Record<string, unknown>} Per-season counts and lost seconds
 */
export function auditCbaExposureGapSplit(db, season, rawDirectory) {
	const evidence = collectCbaExposureGames(db, season, rawDirectory);
	const buckets = {
		missingPlayerRows: { games: 0, lostSeconds: 0 },
		incompleteBoxStarters: { games: 0, lostSeconds: 0 },
		incompleteBoxRoster: { games: 0, lostSeconds: 0 },
		missingUpTimeRows: { games: 0, lostSeconds: 0 },
		unresolvedBoxUpTimeTargets: { games: 0, lostSeconds: 0 },
		shortFiveTime: { games: 0, lostSeconds: 0 },
		noCapture: { games: 0, lostSeconds: 0 },
	};
	for (const game of evidence.prepared) {
		if (game.coverage >= MIN_EXPOSURE_COVERAGE) continue;
		const bucket = classifyCbaExposureGame(game);
		buckets[bucket].games += 1;
		buckets[bucket].lostSeconds += game.lostSeconds;
	}

	// Sanity: the split must reconstruct the gate's own blocked count.
	const attributed = Object.values(buckets).reduce((sum, bucket) => sum + bucket.games, 0);
	if (evidence.blocked !== attributed) {
		throw new Error(`Split mismatch for ${season}: ${evidence.blocked} blocked vs ${attributed} attributed`);
	}

	const round = (value) => Number(value.toFixed(2));
	for (const bucket of Object.values(buckets)) bucket.lostSeconds = round(bucket.lostSeconds);
	return {
		auditVersion: 'cba-exposure-gap-split-v1',
		season,
		gameSeconds: evidence.gameSeconds,
		minimumCoverage: evidence.minimumCoverage,
		gamesWithFiveStints: evidence.gamesWithFiveStints,
		passing: evidence.passing,
		blocked: evidence.blocked,
		attributed,
		blockedShare: Number((evidence.blocked / evidence.gamesWithFiveStints).toFixed(6)),
		buckets,
	};
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const repositoryRoot = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(repositoryRoot, 'data/SQL/CBA.sqlite'));
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const seasons = process.argv[3] ? process.argv[3].split(',') : ['2025', '2026'];
		const results = seasons.map((season) => auditCbaExposureGapSplit(
			db, season, path.join(repositoryRoot, `data/raw/cba/pbp/${season}`),
		));
		console.log(JSON.stringify({
			generatedAt: new Date().toISOString(),
			database: path.relative(repositoryRoot, databasePath),
			seasons: results,
		}, null, 2));
	} finally {
		db.close();
	}
}
