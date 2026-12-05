#!/usr/bin/env node
// Read-only diagnostic: where do CBA periods lose every five-player second?
//
// A period with zero five time is a game-period whose positive-duration stints all
// carry a lineup that is not exactly five distinct players (the gate requires both
// sides, so one drifting side makes the whole stint non-five). This script walks the
// period's stints in clock order, finds the first stint where a side leaves the five,
// and reports the side, the drift direction (under 5, over 5, or duplicate) and the
// clock. Each zero period is also labelled with the exposure-bucket cause from
// `audit_cba_exposure_gap_split.mjs`. No database or capture is written.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
	classifyCbaExposureGame,
	collectCbaExposureGames,
} from './audit_cba_exposure_gap_split.mjs';

/**
 * @description Reads one side's lineup and reports how it departs from five.
 * @param {unknown} hash - Stored `home_lineup_hash` or `away_lineup_hash` value.
 * @returns {{valid: boolean, length: number, distinct: number, direction: 'under'|'over'|'duplicate'|null}} Lineup state
 */
function inspectLineup(hash) {
	let lineup;
	try { lineup = JSON.parse(String(hash)); } catch { return { valid: false, length: 0, distinct: 0, direction: 'under' }; }
	if (!Array.isArray(lineup)) return { valid: false, length: 0, distinct: 0, direction: 'under' };
	const length = lineup.length;
	const distinct = new Set(lineup.map(String)).size;
	if (length === 5 && distinct === 5) return { valid: true, length, distinct, direction: null };
	if (length < 5) return { valid: false, length, distinct, direction: 'under' };
	if (length > 5) return { valid: false, length, distinct, direction: 'over' };
	return { valid: false, length, distinct, direction: 'duplicate' };
}

/**
 * @description Walks one period's stints and locates each side's first departure from five.
 * @param {Array<Record<string, any>>} periodStints - Stints of one game-period, in clock order.
 * @param {'home'|'away'} side - Side to inspect.
 * @returns {{departureClock: string|null, direction: string|null, length: number, distinct: number, lastFiveClock: string|null}} Drift evidence
 */
function firstDeparture(periodStints, side) {
	const hashKey = side === 'home' ? 'home_lineup_hash' : 'away_lineup_hash';
	let lastFiveClock = null;
	for (const stint of periodStints) {
		const state = inspectLineup(stint[hashKey]);
		if (state.valid) { lastFiveClock = String(stint.start_clock ?? ''); continue; }
		return {
			departureClock: String(stint.start_clock ?? ''),
			direction: state.direction,
			length: state.length,
			distinct: state.distinct,
			lastFiveClock,
		};
	}
	return { departureClock: null, direction: null, length: 5, distinct: 5, lastFiveClock };
}

/**
 * @description Quantifies zero-five periods by season, period, side and drift direction.
 * @param {DatabaseSync} db - Open read-only CBA archive.
 * @param {string} season - Catalog season to inspect.
 * @param {string} rawDirectory - Immutable raw PBP capture directory (bucket causes).
 * @returns {Record<string, unknown>} Zero-period inventory and aggregates
 */
export function auditCbaZeroFivePeriods(db, season, rawDirectory) {
	const rows = db.prepare(`
		SELECT s.game_id AS game_id, s.period AS period, s.start_clock AS start_clock,
			s.duration_seconds AS duration_seconds,
			s.home_lineup_hash AS home_lineup_hash, s.away_lineup_hash AS away_lineup_hash
		FROM game_stints s JOIN games g ON g.id = s.game_id
		WHERE g.season_id = ? AND g.game_state = 'final'
		ORDER BY s.game_id, s.period, s.start_clock DESC
	`).all(season);

	/** @type {Map<string, Array<Record<string, any>>>} */
	const byGamePeriod = new Map();
	for (const row of rows) {
		if (!(Number(row.duration_seconds) > 0)) continue;
		const key = `${row.game_id}|${row.period}`;
		if (!byGamePeriod.has(key)) byGamePeriod.set(key, []);
		byGamePeriod.get(key).push(row);
	}

	// The exposure bucket for every blocked game; zero periods only occur in blocked games.
	const evidence = collectCbaExposureGames(db, season, rawDirectory);
	const bucketByGame = new Map();
	for (const game of evidence.prepared) {
		if (game.coverage === null || game.coverage >= evidence.minimumCoverage) continue;
		bucketByGame.set(game.gameId, classifyCbaExposureGame(game));
	}

	const periods = [];
	for (const [key, stintRows] of byGamePeriod) {
		const [gameId, rawPeriod] = key.split('|');
		const allFive = stintRows.every((stint) =>
			inspectLineup(stint.home_lineup_hash).valid && inspectLineup(stint.away_lineup_hash).valid);
		if (allFive) continue;
		const fiveSeconds = stintRows
			.filter((stint) => inspectLineup(stint.home_lineup_hash).valid
				&& inspectLineup(stint.away_lineup_hash).valid)
			.reduce((total, stint) => total + Number(stint.duration_seconds), 0);
		if (fiveSeconds > 0) continue;
		const home = firstDeparture(stintRows, 'home');
		const away = firstDeparture(stintRows, 'away');
		const driftingSides = [home, away]
			.map((side, index) => side.direction ? { side: index === 0 ? 'home' : 'away', ...side } : null)
			.filter(Boolean);
		periods.push({
			gameId,
			period: Number(rawPeriod),
			bucket: bucketByGame.get(gameId) ?? 'unclassified',
			driftingSide: driftingSides.length === 2 ? 'both' : driftingSides[0]?.side ?? 'none',
			departures: driftingSides,
			nonFiveSeconds: Number(stintRows.reduce(
				(total, stint) => total + Number(stint.duration_seconds), 0).toFixed(2)),
		});
	}

	const byPeriod = {};
	const bySide = { home: 0, away: 0, both: 0, none: 0 };
	const byDirection = { under: 0, over: 0, duplicate: 0 };
	const byBucket = {};
	const byDepartureClock = {};
	const bySeasonPeriod = {};
	let openingDepartures = 0;
	let departureCount = 0;
	let nonFiveSeconds = 0;
	const periodLength = (period) => (period <= 4 ? 600 : 300);
	for (const period of periods) {
		byPeriod[String(period.period)] = (byPeriod[String(period.period)] ?? 0) + 1;
		bySide[period.driftingSide] += 1;
		nonFiveSeconds += period.nonFiveSeconds;
		for (const departure of period.departures) {
			departureCount += 1;
			byDirection[departure.direction] = (byDirection[departure.direction] ?? 0) + 1;
			const clock = departure.departureClock ?? 'unknown';
			byDepartureClock[clock] = (byDepartureClock[clock] ?? 0) + 1;
			const [minutes, seconds] = clock.split(':').map(Number);
			const elapsed = Number.isFinite(minutes) && Number.isFinite(seconds)
				? periodLength(period.period) - (minutes * 60 + seconds) : 0;
			if (elapsed <= 0) openingDepartures += 1;
		}
		byBucket[period.bucket] = (byBucket[period.bucket] ?? 0) + 1;
	}
	for (const period of periods) {
		const key = String(period.period);
		if (!bySeasonPeriod[key]) bySeasonPeriod[key] = { zeroPeriods: 0, games: new Set(), secondsLost: 0 };
		bySeasonPeriod[key].zeroPeriods += 1;
		bySeasonPeriod[key].games.add(period.gameId);
		bySeasonPeriod[key].secondsLost += period.nonFiveSeconds;
	}
	for (const entry of Object.values(bySeasonPeriod)) {
		entry.games = entry.games.size;
		entry.secondsLost = Number(entry.secondsLost.toFixed(2));
	}

	return {
		auditVersion: 'cba-zero-five-periods-v1',
		season,
		zeroPeriods: periods.length,
		gamesWithZeroPeriod: new Set(periods.map((period) => period.gameId)).size,
		periodSides: periods.length * 2,
		byPeriod,
		byDriftingSide: bySide,
		byDepartureDirection: byDirection,
		byExposureBucket: byBucket,
		byDepartureClock,
		openingDepartures,
		departureCount,
		nonFiveSeconds: Number(nonFiveSeconds.toFixed(2)),
		bySeasonPeriod,
		periods,
	};
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const repositoryRoot = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(repositoryRoot, 'data/SQL/CBA.sqlite'));
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const seasons = process.argv[3] ? process.argv[3].split(',') : ['2025', '2026'];
		const results = seasons.map((season) => auditCbaZeroFivePeriods(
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
