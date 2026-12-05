import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(__dirname, '..');
const dispatcher = path.join(repositoryRoot, 'scripts/audit_cba.mjs');

/**
 * @description Runs the CBA audit dispatcher and captures its output.
 * @param {string[]} args - Dispatcher arguments.
 * @returns {{status: number|null, stdout: string, stderr: string}} Spawn result
 */
function runDispatcher(args) {
	const result = spawnSync(process.execPath, [dispatcher, ...args], {
		cwd: repositoryRoot,
		encoding: 'utf8',
	});
	return {
		status: result.status,
		stdout: String(result.stdout ?? ''),
		stderr: String(result.stderr ?? ''),
	};
}

test('CBA audit dispatcher lists every subcommand and its module exists', () => {
	const result = runDispatcher(['--help']);
	assert.equal(result.status, 0);
	for (const command of [
		'exposure-split',
		'uptime-tolerance',
		'zero-five',
		'lineup-minutes',
		'lineup-reconciliation',
		'pbp-reconciliation',
		'roster-lineup-rebuild',
		'transition-cases',
	]) {
		assert.match(result.stdout, new RegExp(`\\b${command}\\b`));
	}
	const scriptBlock = fs.readFileSync(dispatcher, 'utf8');
	const modules = [...scriptBlock.matchAll(/'([a-z0-9_]+\.mjs)'/g)].map((match) => match[1]);
	assert.ok(modules.length >= 8);
	for (const module of modules) {
		assert.ok(fs.existsSync(path.join(repositoryRoot, 'scripts', module)), module);
	}
});

test('CBA audit dispatcher rejects a missing or unknown subcommand', () => {
	const missing = runDispatcher([]);
	assert.equal(missing.status, 1);
	assert.match(missing.stdout, /Usage: node scripts\/audit_cba\.mjs/);

	const unknown = runDispatcher(['not-a-command']);
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /Unknown CBA audit subcommand "not-a-command"/);
	assert.match(unknown.stdout, /exposure-split/);
});
