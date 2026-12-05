#!/usr/bin/env node
// One entry point for the CBA exposure and lineup audits.
//
// Each subcommand runs the existing read-only audit module unchanged, so the
// modules stay importable by tests and keep their own argument parsing and output.
// Usage: node scripts/audit_cba.mjs <subcommand> [args...]
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * @description Subcommand -> audit module file in this directory.
 * @type {Record<string, string>}
 */
const COMMANDS = {
	'exposure-split': 'audit_cba_exposure_gap_split.mjs',
	'uptime-tolerance': 'audit_cba_uptime_tolerance_sensitivity.mjs',
	'zero-five': 'audit_cba_zero_five_periods.mjs',
	'lineup-minutes': 'audit_cba_lineup_minutes.mjs',
	'lineup-reconciliation': 'audit_cba_lineup_reconciliation.mjs',
	'pbp-reconciliation': 'audit_cba_pbp_reconciliation.mjs',
	'roster-lineup-rebuild': 'audit_cba_roster_lineup_rebuild.mjs',
	'transition-cases': 'audit_cba_transition_cases.mjs',
};

/**
 * @description Prints the dispatcher usage, one subcommand per line.
 * @returns {void}
 */
function printUsage() {
	console.log([
		'Usage: node scripts/audit_cba.mjs <subcommand> [args...]',
		'',
		'Subcommands:',
		...Object.keys(COMMANDS).map((command) => `  ${command}`),
	].join('\n'));
}

const [command, ...args] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h') {
	printUsage();
	process.exit(command ? 0 : 1);
}
const script = COMMANDS[command];
if (!script) {
	console.error(`Unknown CBA audit subcommand "${command}".`);
	printUsage();
	process.exit(1);
}
const child = spawn(process.execPath, [path.resolve(import.meta.dirname, script), ...args], {
	stdio: 'inherit',
});
child.on('error', (error) => {
	console.error(`Unable to start ${script}: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
child.on('exit', (code, signal) => {
	if (signal) {
		console.error(`CBA audit "${command}" terminated by ${signal}.`);
		process.exit(1);
	}
	process.exit(code ?? 1);
});
