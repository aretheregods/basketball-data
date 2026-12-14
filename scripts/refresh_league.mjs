#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { assertPlanOrder, buildRefreshPlan } from '../src/utils/refreshPlan.mjs';
import { normaliseSince } from '../src/utils/refreshWindow.mjs';

/**
 * @description Refreshes one league-season in the only safe order: box, then provider, then PBP.
 * A box reload purges `team_game_stats` (and with it `provider_metrics`), so running the steps in
 * any other order silently deletes the provider series. Fails fast: the first failing step stops
 * the run, because a later step against a half-refreshed catalog produces misleading data.
 */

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

const league = arg('league');
const season = arg('season') ?? arg('years');
const competitions = arg('competitions') ?? arg('competition');
const dryRun = args.includes('--dry-run');
const skipPbp = args.includes('--skip-pbp');
// A window narrows the run to the games that can still change; see refreshWindow.mjs.
const since = normaliseSince(arg('since'));
const published = arg('published');
if (arg('since') !== undefined && !since) {
	console.error(`--since must be a calendar date like 2026-12-13 (got "${arg('since')}").`);
	process.exit(2);
}

if (!league || !season) {
	console.error('Usage: node scripts/refresh_league.mjs --league=<code> --season=<year> [--competitions=<list>] [--skip-pbp] [--dry-run]');
	process.exit(2);
}

const plan = buildRefreshPlan({ league, season, competitions, since, published });
if (skipPbp) {
	const pbp = plan.steps.find((step) => step.id === 'pbp');
	if (pbp) {
		pbp.skipped = true;
		pbp.reason = 'Skipped by --skip-pbp for the box/provider refresh cadence.';
		pbp.commands = [];
	}
}
const executed = assertPlanOrder(plan);

console.log(`\n🔁 Refresh plan for ${plan.league.toUpperCase()} ${plan.season}`);
console.log(`   Order: ${executed.join(' -> ')}\n`);
for (const step of plan.steps) {
	const status = step.skipped ? 'SKIP' : 'RUN ';
	console.log(`   [${status}] ${step.id.padEnd(8)} ${step.reason}`);
	for (const command of step.commands) console.log(`            ${command.join(' ')}`);
}

if (dryRun) {
	console.log('\n(dry run: nothing executed)');
	process.exit(0);
}

for (const step of plan.steps) {
	if (step.skipped) continue;
	for (const [executable, ...commandArgs] of step.commands) {
		console.log(`\n▶️ ${step.id}: ${[executable, ...commandArgs].join(' ')}`);
		const result = spawnSync(executable === 'node' ? process.execPath : executable, commandArgs, {
			cwd: root,
			stdio: 'inherit',
		});
		if (result.status !== 0) {
			console.error(`\n❌ Refresh stopped at the ${step.id} step (exit ${result.status}). ` +
				'Later steps were not run: they would read a half-refreshed catalog.');
			process.exit(result.status ?? 1);
		}
	}
}
console.log(`\n✅ Refresh complete for ${plan.league.toUpperCase()} ${plan.season}.`);
