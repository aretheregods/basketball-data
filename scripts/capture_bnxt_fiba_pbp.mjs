#!/usr/bin/env node

/**
 * @file capture_bnxt_fiba_pbp.mjs
 * @description Captures BNXT League event-level play-by-play from the league's
 * own Sportpress API (the backend of bnxtleague.com).
 *
 * The official league site publishes the season fixture list and the event feed
 * for each finished game, so no third-party portal is consulted. Unplayed
 * fixtures are excluded by status, and uncapturable fixtures are reported, never
 * synthesized: a fixture without events keeps whatever payload the archive
 * already holds.
 *
 * Usage:
 *   node scripts/capture_bnxt_fiba_pbp.mjs --season=2026,2027 [--pause=250] [--limit=N] [--dry-run]
 */

import fs from 'fs/promises';
import path from 'path';
import { fetchBnxtLeagueSchedule } from '../src/scrapers/europe/harvesters/BnxtLeaguePbp.mjs';
import { fetchBnxtLeaguePbp } from '../src/scrapers/europe/harvesters/BnxtLeaguePbp.mjs';

const WAIT_MS = [2000, 5000, 10000];

/**
 * @description Parses `--key=value` command-line arguments.
 * @returns {Record<string, string>} Parsed options.
 */
function parseArgs() {
	const args = {};
	for (const argument of process.argv.slice(2)) {
		if (!argument.startsWith('--')) continue;
		const [key, value] = argument.replace('--', '').split('=');
		args[key] = value ?? 'true';
	}
	return args;
}

/**
 * @description Sleeps for a fixed interval.
 * @param {number} ms - Milliseconds to wait.
 * @returns {Promise<void>} Resolves after the wait.
 */
function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @description Reads an archived payload without throwing.
 * @param {string} filePath - Archive path.
 * @returns {Promise<Object|null>} Parsed payload, or null when absent or invalid.
 */
async function readJson(filePath) {
	try {
		return JSON.parse(await fs.readFile(filePath, 'utf8'));
	} catch {
		return null;
	}
}

/**
 * @description Says whether an archived payload already holds event-level play-by-play.
 * @param {Object|null} payload - Archived payload.
 * @returns {boolean} True when the payload is a non-empty LiveStats capture.
 */
function holdsEventPlayByPlay(payload) {
	if (!payload || !payload.data) return false;
	if (payload.source === 'fiba_livestats') {
		return Array.isArray(payload.data.pbp) && payload.data.pbp.length > 0;
	}
	if (payload.source === 'bnxt_league') {
		return Array.isArray(payload.data.events) && payload.data.events.length > 0;
	}
	return false;
}

/**
 * @description Captures one season's playable fixtures into the BNXT archive.
 * @param {string} season - BNXT end-year season label, e.g. `2026`.
 * @param {Object} options - Capture options.
 * @param {number} options.pauseMs - Polite delay between requests.
 * @param {number} options.limit - Maximum fixtures to fetch.
 * @param {boolean} options.dryRun - Report without fetching or writing.
 * @returns {Promise<{written: number, skipped: number, failed: string[], fixtures: number, withGeniusId: number}>} Capture summary.
 */
async function captureSeason(season, { pauseMs, limit, dryRun }) {
	const archiveDir = path.resolve('data/raw/europe/pbp/bnxt', season);
	await fs.mkdir(archiveDir, { recursive: true });
	const games = await fetchBnxtLeagueSchedule(season);
	const playable = games.filter((game) => game.status === 'finished');
	console.log(
		`[capture] BNXT ${season}: ${games.length} league fixtures, ${playable.length} finished`
	);
	const summary = {
		fixtures: games.length,
		withGeniusId: playable.length,
		written: 0,
		skipped: 0,
		failed: [],
	};
	let fetched = 0;
	for (const game of playable) {
		const gameId = `N${season}_${game.external_id}`;
		const filePath = path.join(archiveDir, `${gameId}.json`);
		const archived = await readJson(filePath);
		if (holdsEventPlayByPlay(archived)) {
			summary.skipped++;
			continue;
		}
		if (fetched >= limit) continue;
		if (dryRun) {
			console.log(`[capture] would fetch ${gameId}`);
			fetched++;
			continue;
		}
		let payload = null;
		let lastError = null;
		let publishedNoEvents = false;
		for (let attempt = 0; attempt <= WAIT_MS.length && !payload; attempt++) {
			try {
				const leaguePayload = await fetchBnxtLeaguePbp(game.external_id);
				if (leaguePayload.events.length > 0) payload = leaguePayload;
				else {
					// An empty feed is the provider's answer, not a transient failure:
					// a forfeited or unplayed game never had events. Retrying cannot
					// change it, so the fixture is reported once and left alone.
					publishedNoEvents = true;
					lastError = new Error('the league feed published no events for this game');
					break;
				}
			} catch (error) {
				lastError = error;
				if (attempt < WAIT_MS.length) await sleep(WAIT_MS[attempt]);
			}
		}
		if (!payload) {
			summary.failed.push(`${gameId}: ${lastError.message}${publishedNoEvents ? ' (no event-level record)' : ''}`);
			continue;
		}
		const record = {
			gameId,
			competitionId: `BNXT${season}`,
			seasonYear: String(season),
			source: 'bnxt_league',
			geniusId: game.genius_id ? String(game.genius_id) : null,
			data: payload,
		};
		await fs.writeFile(filePath, JSON.stringify(record));
		summary.written++;
		fetched++;
		if (pauseMs > 0) await sleep(pauseMs);
	}
	return summary;
}

/**
 * @description Runs the capture for every requested season.
 * @returns {Promise<void>} Resolves when every season has been processed.
 */
async function main() {
	const args = parseArgs();
	const seasons = String(args.season || '2027')
		.split(',')
		.map((value) => value.trim())
		.filter(Boolean);
	const pauseMs = args.pause === undefined ? 250 : Number(args.pause);
	const limit = args.limit === undefined ? Infinity : Number(args.limit);
	const dryRun = args['dry-run'] === 'true';
	let failed = 0;
	for (const season of seasons) {
		const summary = await captureSeason(season, { pauseMs, limit, dryRun });
		failed += summary.failed.length;
		console.log(
			`[capture] BNXT ${season}: wrote ${summary.written}, skipped ${summary.skipped}, failed ${summary.failed.length}`
		);
		for (const failure of summary.failed) console.log(`[capture]   failed ${failure}`);
	}
	console.log(`[capture] done: ${failed} fixture(s) could not be captured`);
}

main().catch((error) => {
	console.error(`[capture] failed: ${error.message || error}`);
	process.exitCode = 1;
});
