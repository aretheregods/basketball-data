#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { newestSettledDate, readPublishedContext } from '../src/utils/publishedContext.mjs';
import { findCoverageDrops, readCoverage } from '../src/utils/refreshCoverage.mjs';
import { normaliseSince } from '../src/utils/refreshWindow.mjs';

/**
 * @description Refreshes every product league in the safe box -> provider -> PBP order, one
 * league-season at a time, then optionally applies the generated changes to a D1 target.
 *
 * The league keys, ETL runners and competition ids come from the shared registry, so a
 * league cannot be refreshed through a runner the API does not use. Seasons are the
 * in-progress season label for each league; pass `--season=YYYY` to override every league
 * for a backfill.
 *
 * Usage:
 *   node scripts/refresh_all_leagues.mjs [--only=NBA,WNBA] [--season=2026]
 *     [--skip-pbp] [--scores-only] [--sync=none|local|remote] [--dry-run]
 *
 * `--scores-only` publishes the schedule and game rows without the season's stat or PBP
 * rows, which is the affordable cadence for the intraday refresh.
 *
 * Remote sync is explicit: it writes the production D1s. Without `--sync`, the run only
 * updates the local SQLite staging files and prints what would be applied.
 */

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);

/** @returns {string | undefined} */
function arg(name) {
	const prefix = `--${name}=`;
	return args.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

const dryRun = args.includes('--dry-run');
const skipPbp = args.includes('--skip-pbp');
const scoresOnly = args.includes('--scores-only');
const syncTarget = arg('sync') ?? 'none';
if (!['none', 'local', 'remote'].includes(syncTarget)) {
	throw new Error(`--sync must be none, local or remote (got ${syncTarget})`);
}
const seasonOverride = arg('season');
// A window keeps the refresh proportional to the games that can still change. Without it the
// run walks the whole season, which is what the intraday cadence was doing.
// `--published` names what the catalog already holds, so a runner with no local memory
// fetches only the games the API does not already serve as final.
const published = arg('published');
const since = normaliseSince(arg('since'));
if (arg('since') !== undefined && !since) {
	throw new Error(`--since must be a calendar date like 2026-12-13 (got "${arg('since')}").`);
}
const only = (arg('only') ?? '')
	.split(',')
	.map((code) => code.trim().toUpperCase())
	.filter(Boolean);

/** Current season label per product league. Cross-calendar leagues use the start year. */
const SEASONS = Object.freeze({
	NBA: '2026',
	WNBA: '2026',
	EUROLEAGUE: '2026',
	EUROCUP: '2026',
	BNXT: '2027',
	KORISLIIGA: '2026',
	BLEAGUE: '2026',
	CBA: '2026',
	NBL: '2026',
});

const registry = JSON.parse(
	readFileSync(path.resolve(root, '../cloudflare/packages/contracts/src/league-registry.json'), 'utf8'),
);
const targets = registry
	.filter((entry) => !only.length || only.includes(entry.code))
	.map((entry) => ({
		code: entry.code,
		runner: entry.etlRunner,
		competitions: entry.competitionIds,
		season: seasonOverride ?? SEASONS[entry.code],
	}));

const unknown = only.filter((code) => !registry.some((entry) => entry.code === code));
if (unknown.length) throw new Error(`Unknown league code(s): ${unknown.join(', ')}`);
const missingSeason = targets.filter((target) => !target.season);
if (missingSeason.length) {
	throw new Error(`No season is registered for: ${missingSeason.map((target) => target.code).join(', ')}`);
}

/**
 * @param {string[]} command
 * @returns {boolean} True when the command succeeded (or the run is a dry run).
 */
function run(command) {
	console.log(`\n▶️ ${command.join(' ')}`);
	if (dryRun) return true;
	const result = spawnSync(command[0] === 'node' ? process.execPath : command[0], command.slice(1), {
		cwd: root,
		stdio: 'inherit',
	});
	if (result.status !== 0) {
		console.error(`\n❌ Command failed with exit ${result.status}.`);
		return false;
	}
	return true;
}

// When the catalog file is given and no window is, each league starts at its own newest
// settled date, so a league that stopped playing last week is not walked from today and a
// league with a late game is not walked from a guess. An explicit `--since` still wins.
const publishedContext = published ? readPublishedContext(published) : null;

const failures = [];
for (const target of targets) {
	const leagueSince = since ?? (publishedContext ? newestSettledDate(publishedContext, target.runner) : undefined);
	const common = [`--league=${target.runner}`, `--years=${target.season}`];
	// Container runners (Europe, Asia) must scope to the API-supported competition ids;
	// standalone runners reject or ignore an unrelated competition list.
	if (['europe', 'asia'].includes(target.runner)) {
		common.push(`--competitions=${target.competitions.join(',')}`);
	}
			const refresh = [
			'node',
			'scripts/refresh_league.mjs',
			...common,
			...(skipPbp ? ['--skip-pbp'] : []),
			...(leagueSince ? [`--since=${leagueSince}`] : []),
			...(published ? [`--published=${published}`] : []),
		];
	const catalog = path.join(root, 'data', 'SQL', `${target.code}.sqlite`);
	console.log(`\n=== ${target.code} (${target.runner} ${target.season}; ${target.competitions.join(', ')}) ===`);
	if (leagueSince) {
		console.log(`   Window: games on or after ${leagueSince}${since ? ' (from --since)' : " (from the league's newest settled date)"}.`);
	}
	const coverageBefore = readCoverage(catalog);
	if (!run(refresh)) {
		// One league's source failure must not block every other league's update, and its
		// half-refreshed catalog must not be synced. The run still exits non-zero.
		failures.push(target.code);
		continue;
	}
	const coverageAfter = readCoverage(catalog);
	const coverageDrops = findCoverageDrops(coverageBefore, coverageAfter);
	if (coverageDrops.length) {
		// A load that loses rows is a transform or source regression, not a refresh. Keep the
		// previously published rows by refusing to sync this league, and report the metrics.
		console.error(`\n❌ ${target.code} coverage dropped after refresh: ${coverageDrops.join(', ')}. ` +
			'This league was not synced; inspect the stage output before retrying.');
		failures.push(`${target.code} coverage`);
		continue;
	}
	if (coverageAfter) {
		console.log(`\n✅ ${target.code} coverage held: ${coverageAfter.finalGames} finals, ` +
			`${coverageAfter.teamGameStats} team rows, ${coverageAfter.providerTeamRows ?? 'n/a'} provider-native rows, ` +
			`${coverageAfter.pbpEvents} PBP events in ${coverageAfter.pbpGames} games.`);
	}
	if (syncTarget !== 'none' && !run(['node', 'run.js', ...common, '--step=sync', `--${syncTarget}=true`, ...(scoresOnly ? ['--scores-only=true'] : [])])) {
		failures.push(`${target.code} sync`);
	}
}

if (failures.length) {
	console.error(`\n❌ Refresh failed for: ${failures.join(', ')}. The failing leagues were not synced; ` +
		'check the stage log before retrying them.');
	process.exitCode = 1;
} else {
	console.log(dryRun
		? '\n(dry run: nothing executed)'
		: `\n✅ Refreshed ${targets.map((target) => target.code).join(', ')}${syncTarget === 'none' ? ' (local staging only)' : ` and synced to ${syncTarget} D1`}.`);
}
