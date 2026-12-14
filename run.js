#!/usr/bin/env node

/**
 * @file run.js
 * @description Lean CLI entry point & global orchestrator for Basketball ETL Pipeline.
 * Parses dynamic CLI options and coordinates execution across pipeline stages.
 */

import { WNBAScraper } from './src/scrapers/wnba/wnba.mjs';
import { NBAScraper } from './src/scrapers/nba/nba.mjs';
import { EuropeScraper } from './src/scrapers/europe/europe.mjs';
import { LnbpScraper } from './src/scrapers/mexico/LnbpScraper.mjs';
import { CeblScraper } from './src/scrapers/canada/CeblScraper.mjs';
import { BsnScraper } from './src/scrapers/puertorico/BsnScraper.mjs';
import { SouthAmericaScraper } from './src/scrapers/southamerica/SouthAmericaScraper.mjs';
import { NblScraper } from './src/scrapers/nbl/NblScraper.mjs';
import { AsiaScraper } from './src/scrapers/asia/AsiaScraper.mjs';
import { BLeagueScraper } from './src/scrapers/bleague/BLeagueScraper.mjs';
import { CbaScraper } from './src/scrapers/cba/CbaScraper.mjs';
import { extractStage } from './src/stages/1-extract.mjs';
import { transformStage } from './src/stages/2-transform.mjs';
import { loadStage } from './src/stages/3-load.mjs';
import { syncStage } from './src/stages/4-sync.mjs';
import { assertPbpSupported } from './src/utils/pbp_support.mjs';
import { normaliseSince } from './src/utils/refreshWindow.mjs';
import { readPublishedContext, settledGameIds } from './src/utils/publishedContext.mjs';

// Audit Engine and Web Server imports
import { AuditEngine } from './src/audit/AuditEngine.mjs';
import { startServer } from './src/audit/server.mjs';
import fs from 'fs';
import path from 'path';
import { spawn } from 'node:child_process';

/**
 * @description Parses process.argv arguments into an options object.
 * Supports flags formatted as --key=value or standalone flags.
 * @returns {Record<string, string>}
 */
function parseArgs() {
	/** @type {Record<string, string>} */
	const args = {};
	process.argv.slice(2).forEach(arg => {
		if (arg.startsWith('--')) {
			const cleanArg = arg.replace('--', '');
			if (cleanArg.includes('=')) {
				const [key, value] = cleanArg.split('=');
				args[key] = value;
			} else {
				args[cleanArg] = 'true';
			}
		}
	});
	return args;
}

// Master registry defining the scrapers for each league
const LEAGUE_SCRAPERS = {
	wnba: (options) => new WNBAScraper(options),
	nba: (options) => new NBAScraper(options),
	europe: (options) => new EuropeScraper(options),
	mexico: (options) => new LnbpScraper(options),
	canada: (options) => new CeblScraper(options),
	puertorico: (options) => new BsnScraper(options),
	southamerica: (options) => new SouthAmericaScraper(options),
	nbl: (options) => new NblScraper(options),
	asia: (options) => new AsiaScraper(options),
	bleague: (options) => new BLeagueScraper(options),
	cba: (options) => new CbaScraper(options),
};

/**
 * @description Runs a beautiful command-line terminal audit of all local sqlite databases.
 * @returns {void}
 */
function runCliAudit() {
	console.log(`\n====================================================================================================`);
	console.log(`                             🏀 LIKELYHIGH ETL LOCAL HEALTH REPORT`);
	console.log(`====================================================================================================`);
	console.log(String().padEnd(16) + ' | ' + 'Season'.padEnd(6) + ' | ' + 'Games'.padStart(6) + ' | ' + 'PBP Coverage'.padStart(12) + ' | ' + 'Mismatches'.padStart(10) + ' | ' + 'Missing'.padStart(8) + ' | ' + 'Low-Min'.padStart(8) + ' | ' + 'Pending'.padStart(8));
	console.log(`----------------------------------------------------------------------------------------------------`);

	const dbDir = path.resolve('data/SQL');
	let totalGamesCount = 0;
	let totalMismatchCount = 0;
	let totalMissingCount = 0;
	let totalLowMinCount = 0;
	let totalPendingCount = 0;

	if (fs.existsSync(dbDir)) {
		const files = fs.readdirSync(dbDir).filter(f => f.endsWith('.sqlite'));
		for (const file of files) {
			const dbPath = path.join(dbDir, file);
			const league = file.replace('.sqlite', '');
			try {
				const engine = new AuditEngine(dbPath);
				const report = engine.runFullAudit();

				for (const [season, sData] of Object.entries(report.seasons)) {
					const mismatches = sData.scoreMismatches.length;
					const missing = sData.missingBoxscores.length;
					const lowMin = sData.lowMinAnomalies.length;
					const pending = sData.syncStatus.unsyncedGames;

					const pbpCoverage = (sData.pbpStats && sData.pbpStats.pbpCoveragePct !== undefined)
						? `${sData.pbpStats.pbpCoveragePct}% (${sData.pbpStats.pbpGamesCount})`
						: '0%';

					console.log(
						league.toUpperCase().padEnd(16) + ' | ' +
						season.padEnd(6) + ' | ' +
						String(sData.gamesCount).padStart(6) + ' | ' +
						pbpCoverage.padStart(12) + ' | ' +
						String(mismatches).padStart(10) + ' | ' +
						String(missing).padStart(8) + ' | ' +
						String(lowMin).padStart(8) + ' | ' +
						String(pending).padStart(8)
					);

					totalGamesCount += sData.gamesCount;
					totalMismatchCount += mismatches;
					totalMissingCount += missing;
					totalLowMinCount += lowMin;
					totalPendingCount += pending;
				}
			} catch (err) {
				console.log(`${league.toUpperCase().padEnd(16)} | ❌ Audit execution failed: ${err.message}`);
			}
		}
	} else {
		console.log(`⚠️  No databases folder found at "${dbDir}". Try running a full ETL run first.`);
	}

	console.log(`----------------------------------------------------------------------------------`);
	console.log(
		'TOTALS'.padEnd(16) + ' | ' +
		''.padEnd(6) + ' | ' +
		String(totalGamesCount).padStart(6) + ' | ' +
		String(totalMismatchCount).padStart(10) + ' | ' +
		String(totalMissingCount).padStart(8) + ' | ' +
		String(totalLowMinCount).padStart(8) + ' | ' +
		String(totalPendingCount).padStart(8)
	);
	console.log(`==================================================================================`);

	// Log unmapped entities summary
	const unmappedPath = path.resolve('data/unmapped_entities.json');
	if (fs.existsSync(unmappedPath)) {
		try {
			const content = JSON.parse(fs.readFileSync(unmappedPath, 'utf8'));
			const teamsCount = Array.isArray(content.teams) ? content.teams.length : 0;
			const playersCount = Array.isArray(content.players) ? content.players.length : 0;
			console.log(`⚠️  Unmapped Entities Logged: ${teamsCount} Teams, ${playersCount} Players.`);
		} catch (e) {
			// Ignored
		}
	} else {
		console.log(`🟢 No unmapped entities logged.`);
	}
	console.log(`==================================================================================\n`);
}

/**
 * @description Runs the CBA Tencent supplement harvest as a pipeline step, forwarding
 * `--dry-run`, `--smoke` and `--force`. The child process is the same repeatable
 * script the npm task uses; its exit code is enforced so a failed smoke test fails the
 * pipeline rather than being logged as success.
 * @param {string} year - Season start year
 * @param {Record<string, string>} flags - Parsed CLI flags
 * @returns {Promise<void>}
 */
async function runCbaSupplementHarvest(year, flags) {
	const script = path.resolve('scripts/harvest_cba_tencent_supplements.mjs');
	const args = [script, year];
	if (flags['dry-run'] === 'true') args.push('--dry-run');
	if (flags.smoke === 'true') args.push('--smoke');
	if (flags.force === 'true') args.push('--force');
	if (flags.limit) args.push('--limit', String(flags.limit));
	await new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { stdio: 'inherit', cwd: process.cwd() });
		child.on('error', reject);
		child.on('exit', (code) => code === 0
			? resolve()
			: reject(new Error(`CBA supplement harvest for ${year} exited with code ${code}`)));
	});
}

/**
 * @description Main pipeline orchestrator function.
 * @returns {Promise<void>}
 */
async function main() {
	const flags = parseArgs();

	// Dynamic fallbacks
	const targetLeagues = flags.league ? flags.league.split(',') : ['wnba'];
	const targetYears = flags.years ? flags.years.split(',') : [new Date().getFullYear().toString()];

	// Allow targeting specific steps: --step=extract or run all by default
	const activeSteps = flags.step ? flags.step.split(',') : ['extract', 'transform', 'load', 'sync'];
	// Stage 4 resolves per-league API D1 targets from config/d1_targets.json. An explicit
	// --database or D1_DATABASE_NAME remains an override for legacy/shared targets.
	const databaseName = flags.database || process.env.D1_DATABASE_NAME;
	const remoteSync = flags.remote === 'true';
	const localSync = flags.local === 'true';
	// Refresh runs opt into strict mode: a stage error must stop the run instead of
	// silently transforming and loading the previous capture as if it were new data.
	const strict = flags.strict === 'true';
	const workerConfig = flags.config;
	if (remoteSync && localSync) throw new Error('Choose only one Stage 4 target: --local=true or --remote=true.');
	const boxscoreType = flags['boxscore-type'] || flags.type || 'traditional';
	// `--competitions` is optional: when absent each scraper applies its own league-aware
	// default (europe -> 'euroleague', asia -> 'bcl_asia', southamerica -> 'bcla'). Passing a
	// global default here would poison every non-European league with a European competition.
	const competitions = flags.competitions || flags.competition || undefined;
	// `--since=YYYY-MM-DD` narrows the run to the games that can still change. A refresh that
	// walks the whole season downloads and rebuilds thousands of settled games; the window
	// keeps a run proportional to the new ones. An invalid date stops the run instead of
	// silently refreshing the season.
	const since = normaliseSince(flags.since);
	if (flags.since !== undefined && !since) {
		throw new Error(`--since must be a calendar date like 2026-12-13 (got "${flags.since}").`);
	}
	// `--published=<file>` names what the catalog already holds, so a runner without local
	// memory does not re-download a game it has already published as final.
	const publishedContext = flags.published ? readPublishedContext(flags.published) : null;

	// Fast-fail unsupported play-by-play leagues before any scraper is constructed: a PBP run
	// against an unsupported league would fetch every game of the season and write nothing.
	if (boxscoreType === 'pbp') {
		for (const league of targetLeagues) {
			assertPbpSupported(league, boxscoreType);
		}
	}

	// Handle direct --step=supplements interceptor: a repeatable provider harvest that
	// is not part of the default ETL sequence. `--dry-run` plans with no network and
	// `--smoke` performs one live game as a real network smoke test.
	if (activeSteps.includes('supplements')) {
		for (const league of targetLeagues) {
			if (league.toLowerCase() !== 'cba') {
				console.error(`❌ Supplements step is only implemented for CBA, not "${league}".`);
				continue;
			}
			for (const year of targetYears) {
				await runCbaSupplementHarvest(year, flags);
			}
		}
		if (activeSteps.length === 1) return;
	}

	// Handle direct --step=audit interceptor
	if (activeSteps.includes('audit')) {
		runCliAudit();
		// Start the server to view web dashboard
		startServer(3000);
		// Keep process alive when running ONLY audit
		if (activeSteps.length === 1) {
			return new Promise(() => {}); // never resolves, keeps server running
		}
	}

	console.log(`🚀 LikelyHigh Pipeline Initialized.`);
	console.log(`Steps: ${activeSteps.join(' -> ')} | Leagues: ${targetLeagues.join(', ')} | Years: ${targetYears.join(', ')}`);
	console.log(`Games on or after: ${since ?? 'every game in the season (no --since)'}\n`);

	for (const league of targetLeagues) {
		const lowerLeague = league.toLowerCase();
		if (!LEAGUE_SCRAPERS[lowerLeague]) {
			console.error(`❌ League "${league}" not registered in scraper configuration.`);
			continue;
		}

		const scraper = LEAGUE_SCRAPERS[lowerLeague]({ boxscoreType, competitions });

		// Support targeting specific game IDs: --game=xxx or --games=xxx
		if (flags.game || flags.games) {
			const filterVal = flags.game || flags.games;
			console.log(`🎯 Filtering pipeline execution to games containing: "${filterVal}"`);
			const originalGetSlugs = scraper.getSeasonGameSlugs;
			scraper.getSeasonGameSlugs = async function(year) {
				await originalGetSlugs.call(this, year);
				if (this.gameSlugs) {
					const before = this.gameSlugs.length;
					this.gameSlugs = this.gameSlugs.filter(slug =>
						slug.includes(filterVal) || slug.split('-').pop() === filterVal
					);
					console.log(`🎯 Slugs filtered from ${before} down to ${this.gameSlugs.length}`);
				}
				return this;
			};
		}

		for (const year of targetYears) {
			console.log(`\n=== Processing [ ${lowerLeague.toUpperCase()} - ${year} (${boxscoreType}) ] ===`);

			// ------------------------------------------------------------
			// STAGE 1: EXTRACT (Network Request -> Raw Local Disk JSON)
			// ------------------------------------------------------------
			// A run is windowed when it narrowed the season in any way: the transform and the load
			// must then rewrite only the games this pass read, never the whole season.
			let windowed = false;
			/** @type {string[]|undefined} */
			let fetchedIds;
			if (activeSteps.includes('extract')) {
				try {
					const settled = publishedContext ? settledGameIds(publishedContext, lowerLeague) : null;
					if (settled) {
						console.log(`📚 Published context: ${settled.ids.size} settled game(s) from ${settled.leagues.join(', ') || 'no readable league'}${settled.failed.length ? `; unread: ${settled.failed.join(', ')}` : ''}.`);
					}
					fetchedIds = await extractStage(scraper, lowerLeague, year, {
						boxscoreType,
						competitions,
						refresh: flags.refresh === 'true',
						since,
						skipGameIds: settled ? settled.ids : undefined,
					});
					windowed = Boolean(since) || Boolean(settled && settled.ids.size > 0);
				} catch (err) {
					console.error(`❌ Stage 1 [EXTRACT] failed for ${lowerLeague.toUpperCase()} - ${year}:`, err.message);
					if (activeSteps.length === 1 || strict) throw err;
				}
			}

			// ------------------------------------------------------------
			// STAGE 2: TRANSFORM (Read Raw JSON -> Clean/Normalize in Memory)
			// ------------------------------------------------------------
			let cleanedGamesArray = { players: [], teams: [] };
			if (activeSteps.includes('transform')) {
				try {
					cleanedGamesArray = await transformStage(lowerLeague, year, {
						boxscoreType,
						competitions,
						since,
						windowIds: windowed && Array.isArray(fetchedIds) ? fetchedIds : undefined,
						...(['wnba', 'nbl', 'bleague'].includes(lowerLeague) && scraper.schedule ? { schedule: scraper.schedule } : {}),
					});
				} catch (err) {
					console.error(`❌ Stage 2 [TRANSFORM] failed for ${lowerLeague.toUpperCase()} - ${year}:`, err.message);
					if (activeSteps.length === 1 || strict) throw err;
				}
			}

			// ------------------------------------------------------------
			// STAGE 3: LOAD (Clean Array -> Local SQLite Database Staging)
			// ------------------------------------------------------------
			if (activeSteps.includes('load')) {
				try {
					await loadStage(lowerLeague, year, cleanedGamesArray, { boxscoreType, competitions, since, windowed });
				} catch (err) {
					console.error(`❌ Stage 3 [LOAD] failed for ${lowerLeague.toUpperCase()} - ${year}:`, err.message);
					if (activeSteps.length === 1 || strict) throw err;
				}
			}

			// ------------------------------------------------------------
			// STAGE 4: SYNC (Local SQLite Modifications -> Production D1 Edge)
			// ------------------------------------------------------------
			if (activeSteps.includes('sync')) {
				try {
					await syncStage(lowerLeague, year, {
						databaseName, remote: remoteSync, local: localSync, workerConfig,
						fullRefresh: flags['full-refresh'] === 'true',
						scoresOnly: flags['scores-only'] === 'true',
						persistTo: flags['persist-to'],
						workspaceRoot: path.resolve(process.cwd(), '..'), competitions,
					});
				} catch (err) {
					console.error(`❌ Stage 4 [SYNC] failed for ${lowerLeague.toUpperCase()} - ${year}:`, err.message);
					if (activeSteps.length === 1 || strict) throw err;
				}
			}
		}
	}
	console.log('\n✅ Script pipeline task sequence complete.');
}

main().catch(err => {
	console.error('\n❌ FATAL SYSTEM FAILURE:', err);
	process.exit(1);
});
