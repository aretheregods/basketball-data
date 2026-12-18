#!/usr/bin/env node
/**
 * Runs a league refresh from a machine that keeps its state.
 *
 * GitHub runners start empty, so every run there re-downloads the season and rebuilds
 * every staging database. This entry point is for a timer on a host that holds
 * `data/raw` and `data/SQL` between runs, where a cycle reads only the games inside the
 * window.
 *
 * Modes:
 *   intraday  the gate decides which leagues are due, scores only (default)
 *   daily     every league, stats and schedule rows, recent window
 *   weekly    every league, play-by-play included, recent window
 *
 * A window bounds the rebuild; the publish still sends every row the local catalog marks
 * as unsynced, so a run that missed its turn is not lost.
 *
 * Usage:
 *   node scripts/refresh_local.mjs [--mode=intraday|daily|weekly] [--dry-run]
 *     [--days=7] [--base=https://...] [--no-sync]
 *
 * Environment: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` when the shell has no
 * Wrangler login. `INTRADAY_API_BASE` overrides the published API the gate reads.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { INTRADAY_LEAGUES, readFreshness, readPublishedSlates, selectDueLeagues, settledReason } from './intraday_leagues.mjs';

const root = path.resolve(import.meta.dirname, '..');
const lockPath = path.join(root, 'logs', 'refresh-local.lock');

/**
 * @description Reads a `--name=value` argument.
 * @param {string} name - Argument name without dashes.
 * @returns {string|undefined} Argument value.
 */
function arg(name) {
	const prefix = `--${name}=`;
	return process.argv.slice(2).find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

const mode = arg('mode') ?? 'intraday';
if (!['intraday', 'daily', 'weekly'].includes(mode)) {
	throw new Error(`--mode must be intraday, daily or weekly (got "${mode}")`);
}
const dryRun = process.argv.includes('--dry-run');
const syncTarget = process.argv.includes('--no-sync') ? 'none' : 'remote';
const base = (arg('base') ?? process.env.INTRADAY_API_BASE ?? 'https://sports-data-web-staging.likelyhigh.workers.dev').replace(/\/$/, '');
const lookbackDays = Number(arg('days') ?? 7);
if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 60) {
	throw new Error('--days must be an integer between 1 and 60');
}

/** @description Writes a line to stdout and the run log. */
function log(message) {
	const line = `${new Date().toISOString()} ${message}`;
	console.log(line);
	try {
		fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
		fs.appendFileSync(path.join(root, 'logs', 'refresh-local.log'), `${line}\n`);
	} catch {
		// A missing log file must not stop a refresh.
	}
}

/**
 * @description Serialises runs so two timers cannot publish the same league at once.
 * @returns {boolean} True when this process holds the lock.
 */
function acquireLock() {
	fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
	try {
		fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
		return true;
	} catch {
		const pid = Number(fs.readFileSync(lockPath, 'utf8').trim());
		if (Number.isInteger(pid) && pid > 0) {
			try {
				process.kill(pid, 0);
				log(`another refresh is running (pid ${pid}); nothing to do`);
				return false;
			} catch {
				// The owner is gone: take the lock over.
			}
		}
		fs.writeFileSync(lockPath, String(process.pid));
		return true;
	}
}

/**
 * @description Removes the lock file on the way out.
 * @returns {void}
 */
function releaseLock() {
	try {
		if (Number(fs.readFileSync(lockPath, 'utf8').trim()) === process.pid) fs.rmSync(lockPath, { force: true });
	} catch {
		// Nothing to release.
	}
}

/**
 * @description Decides which leagues to refresh and from which date.
 * @returns {Promise<{codes: string[], since: string|undefined, detail: string}>} The plan.
 */
async function plan() {
	const now = new Date();
	if (mode !== 'intraday') {
		const lookback = new Date(now.getTime() - lookbackDays * 86_400_000).toISOString().slice(0, 10);
		return { codes: [...INTRADAY_LEAGUES], since: lookback, detail: `every league, ${lookbackDays}-day window` };
	}
	const leagues = [];
	let readable = 0;
	for (const code of INTRADAY_LEAGUES) {
		try {
			leagues.push({
				code,
				games: await readPublishedSlates({ base, code, now }),
				freshness: await readFreshness({ base, code }),
			});
			readable += 1;
		} catch (error) {
			leagues.push({
				code,
				games: [],
				freshness: null,
				readError: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (readable === 0) {
		throw new Error(`No league catalog could be read from ${base}: ${leagues.map((league) => `${league.code}: ${league.readError}`).join('; ')}`);
	}
	// Same rule as the gate: a catalog that already holds every result is not work, however
	// a stale slate row looks.
	const due = selectDueLeagues(leagues, { now })
		.filter((entry) => !settledReason(leagues.find((league) => league.code === entry.code)?.freshness, now));
	if (due.length === 0) return { codes: [], since: undefined, detail: 'no league has an unfinished game' };
	// No window is chosen here: each league starts at its own newest settled date, which the
	// published catalog names. Daily and weekly modes still take a lookback window.
	return {
		codes: due.map((entry) => entry.code),
		detail: `${due.length} due league(s), window from each league's newest settled date`,
	};
}

if (!acquireLock()) process.exit(0);
try {
	// The ETL decides most of its own state; a short reminder beats a silent partial publish.
	const hasToken = Boolean(process.env.CLOUDFLARE_API_TOKEN);
	if (syncTarget === 'remote' && !hasToken) {
		log('no CLOUDFLARE_API_TOKEN in the environment; the publish will use the local Wrangler login');
	}
	const planned = await plan();
	log(`${mode} refresh: ${planned.detail}`);
	if (planned.codes.length === 0) {
		log('nothing to do');
		process.exit(0);
	}
	// What the databases already hold. A local run has its own catalog, but the published
	// rows are the contract, so the same read keeps both runners honest.
	const contextPath = path.join(root, 'data', 'context', 'published.json');
	const contextResult = spawnSync(process.execPath, [
		'scripts/published_context.mjs',
		`--base=${base}`,
		`--leagues=${planned.codes.join(',')}`,
		`--out=${contextPath}`,
	], { cwd: root, stdio: 'inherit' });
	if (contextResult.status !== 0) log('published catalog read was incomplete; the run will fetch more than it needs');

	const args = [
		'scripts/refresh_all_leagues.mjs',
		`--only=${planned.codes.join(',')}`,
		`--sync=${syncTarget}`,
		...(contextResult.status === 0 ? [`--published=${contextPath}`] : []),
	];
	if (planned.since) args.push(`--since=${planned.since}`);
	if (mode !== 'weekly') args.push('--skip-pbp');
	if (mode === 'intraday') args.push('--scores-only');
	log(`running: node ${args.join(' ')}`);
	if (dryRun) {
		log('dry run: nothing executed');
		process.exit(0);
	}
	const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
	releaseLock();
	process.exit(result.status ?? 1);
} catch (error) {
	releaseLock();
	log(`refresh failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
