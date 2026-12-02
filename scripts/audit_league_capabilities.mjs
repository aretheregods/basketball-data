#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';

import {
	LEAGUE_CAPABILITY_CONTRACT,
	buildCapabilityReport,
	verifyContract,
} from '../src/audit/league_capabilities.mjs';
import { summarizeAllLeagues } from './audit_league_readiness.mjs';

/**
 * @description Writes the frozen league capability contract beside what the catalog actually
 * supports. Exits non-zero when the contract claims more than the data can back, so a refresh
 * that drops rows is caught instead of silently invalidating a documented promise.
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

const today = new Date().toISOString().slice(0, 10);
const measurements = summarizeAllLeagues(root, today);
const report = buildCapabilityReport(LEAGUE_CAPABILITY_CONTRACT, measurements, today);
const serialized = `${JSON.stringify(report, null, 2)}\n`;

console.log(serialized);

const reportArg = arg('report');
if (reportArg) {
	const reportPath = path.resolve(root, reportArg);
	await fs.mkdir(path.dirname(reportPath), { recursive: true });
	await fs.writeFile(reportPath, serialized, { flag: 'wx' });
}

const violations = verifyContract(LEAGUE_CAPABILITY_CONTRACT, measurements);
if (violations.length > 0) {
	process.exitCode = 1;
}
