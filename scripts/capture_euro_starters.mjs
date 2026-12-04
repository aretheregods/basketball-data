#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { EuroleaguePbpHarvester } from '../src/scrapers/europe/pbp/EuroleaguePbpHarvester.mjs';
import { readEuroleagueStartingLineups } from '../src/scrapers/europe/pbp/EuroleaguePbpTransformer.mjs';

/**
 * @description Captures EuroLeague/EuroCup play-by-play together with the provider box
 * score that declares the starting five. The box score is not optional: without it the
 * transformer withholds the lineup stints, because the on-court five cannot be derived
 * from the event order.
 *
 * The script writes the same raw path the transform stage reads, so a later
 * `--step=transform,load` run consumes these captures without refetching.
 */

const COMPETITIONS = Object.freeze({
	euroleague: { database: 'EUROLEAGUE.sqlite', prefix: 'E', folder: 'euroleague' },
	eurocup: { database: 'EUROCUP.sqlite', prefix: 'U', folder: 'eurocup' },
});

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);

/**
 * @description Reads a `--name=value` argument.
 * @param {string} name - Argument name without dashes.
 * @returns {string | undefined} Argument value when present.
 */
function arg(name) {
	const prefix = `--${name}=`;
	return args.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

const competition = String(arg('competition') || '').toLowerCase();
const seasons = String(arg('seasons') || '').split(',').map((value) => value.trim()).filter(Boolean);
const concurrency = Math.max(1, Number(arg('concurrency') || '2'));
const delayMs = Math.max(0, Number(arg('delay') || '2000'));
const reportPath = arg('report');

const config = COMPETITIONS[competition];
if (!config) {
	console.error('Usage: node scripts/capture_euro_starters.mjs --competition=euroleague|eurocup --seasons=2025,2026 [--concurrency=4] [--report=<path>]');
	process.exitCode = 2;
} else if (seasons.length === 0) {
	console.error('At least one season is required');
	process.exitCode = 2;
} else {
	const databasePath = path.join(root, 'data', 'SQL', config.database);
	const database = new DatabaseSync(databasePath, { readOnly: true });
	let catalogGames;
	try {
		catalogGames = database.prepare('SELECT id, season_id, home_score, away_score FROM games').all();
	} finally {
		database.close();
	}

	const bySeason = new Map(seasons.map((season) => [season, []]));
	for (const game of catalogGames) {
		const season = String(game.season_id);
		if (!bySeason.has(season)) continue;
		// A completed game carries both scores. An unplayed fixture has no event stream.
		if (game.home_score === null || game.away_score === null) continue;
		bySeason.get(season).push(String(game.id));
	}

	const harvester = new EuroleaguePbpHarvester();
	const records = [];

	/**
	 * @description Captures one game and writes its raw payload.
	 * @param {string} season - Season label, e.g. `2025`.
	 * @param {string} gameId - Canonical game id, e.g. `E2025_21`.
	 * @returns {Promise<Object>} Capture record.
	 */
	async function captureGame(season, gameId) {
		const outputPath = path.join(root, 'data', 'raw', 'europe', 'pbp', config.folder, season, `${gameId}.json`);
		let payload = null;
		let error = '';
		for (let attempt = 1; attempt <= 4 && !payload; attempt += 1) {
			try {
				// A capture written before the box joined the payload has no declared
				// starters, so an existing file is refetched rather than reused.
				payload = await harvester.fetchEuroleaguePbp(gameId, season);
			} catch (caught) {
				error = caught?.message || String(caught);
			}
			if (!payload) {
				// The provider rate-limits bursts; back off instead of hammering it.
				await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
			}
		}
		// Space requests out: a burst is what returned HTTP 429 for the first run.
		if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
		const starters = payload ? readEuroleagueStartingLineups(payload) : null;
		if (!payload || !starters) {
			return { gameId, season, status: 'blocked', reason: error || 'no box-score declared starting five' };
		}
		await fs.mkdir(path.dirname(outputPath), { recursive: true });
		await fs.writeFile(outputPath, JSON.stringify(payload, null, 2), 'utf8');
		return { gameId, season, status: 'captured', events: payload.pbp?.Rows?.length ?? null, bytes: Buffer.byteLength(JSON.stringify(payload)) };
	}

	for (const season of seasons) {
		const gameIds = bySeason.get(season);
		console.log(`📥 ${competition.toUpperCase()} ${season}: ${gameIds.length} completed games`);
		let cursor = 0;
		const workers = Array.from({ length: Math.min(concurrency, gameIds.length) }, async () => {
			while (cursor < gameIds.length) {
				const index = cursor;
				cursor += 1;
				const record = await captureGame(season, gameIds[index]);
				records.push(record);
				if (record.status !== 'captured') {
					console.warn(`⚠️ ${record.gameId}: ${record.reason}`);
				}
			}
		});
		await Promise.all(workers);
		const captured = records.filter((record) => record.season === season && record.status === 'captured');
		const blocked = records.filter((record) => record.season === season && record.status !== 'captured');
		console.log(`✅ ${competition.toUpperCase()} ${season}: captured ${captured.length}, blocked ${blocked.length}`);
	}

	const summary = {
		captureVersion: 'euro-pbp-with-starters-v1',
		capturedAt: new Date().toISOString(),
		competition,
		seasons,
		captured: records.filter((record) => record.status === 'captured').length,
		blocked: records.filter((record) => record.status !== 'captured').length,
		records,
	};
	if (reportPath) {
		const resolved = path.resolve(process.cwd(), reportPath);
		await fs.mkdir(path.dirname(resolved), { recursive: true });
		await fs.writeFile(resolved, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
	}
	console.log(JSON.stringify({ captured: summary.captured, blocked: summary.blocked }));
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	// The capture runs at import time above; nothing further is required.
}
