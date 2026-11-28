#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FORMAT = 'sports-data-source-capture-manifest';
const VERSION = 1;

async function hashFile(filePath) {
	const before = await stat(filePath);
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(filePath)) hash.update(chunk);
	const after = await stat(filePath);
	if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
		throw new Error(`File changed while hashing: ${filePath}`);
	}
	return { sizeBytes: after.size, sha256: hash.digest('hex') };
}

async function collectFiles(rootDirectory) {
	const root = await realpath(rootDirectory);
	const paths = [];
	async function visit(directory, relativeDirectory) {
		const entries = await readdir(directory, { withFileTypes: true });
		entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
		for (const entry of entries) {
			const absolutePath = path.join(directory, entry.name);
			const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
			if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in a closed capture: ${relativePath}`);
			if (entry.isDirectory()) {
				await visit(absolutePath, relativePath);
			} else if (entry.isFile()) {
				paths.push({ absolutePath, relativePath });
			} else {
				throw new Error(`Unsupported filesystem entry in capture: ${relativePath}`);
			}
		}
	}
	await visit(root, '');
	paths.sort((left, right) => left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0);
	return { root, paths };
}

function assertOutputOutsideRoot(root, outputPath) {
	const relative = path.relative(root, path.resolve(outputPath));
	if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
		throw new Error('Manifest output must be outside the capture root.');
	}
}

export async function createManifest(rootDirectory, outputPath) {
	const { root, paths } = await collectFiles(rootDirectory);
	assertOutputOutsideRoot(root, outputPath);
	const files = [];
	for (const entry of paths) {
		const digest = await hashFile(entry.absolutePath);
		files.push({ path: entry.relativePath, ...digest });
	}
	const manifest = {
		format: FORMAT,
		version: VERSION,
		fileCount: files.length,
		totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
		files,
	};
	const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
	await writeFile(outputPath, serialized, { flag: 'wx' });
	return {
		status: 'created',
		fileCount: manifest.fileCount,
		totalBytes: manifest.totalBytes,
		manifestSha256: createHash('sha256').update(serialized).digest('hex'),
	};
}

function validateManifest(manifest) {
	if (!manifest || manifest.format !== FORMAT || manifest.version !== VERSION || !Array.isArray(manifest.files)) {
		throw new Error('Unsupported or malformed source-capture manifest.');
	}
	let previousPath = '';
	for (const file of manifest.files) {
		if (typeof file.path !== 'string' || file.path.length === 0 || file.path.includes('\\') ||
			path.posix.isAbsolute(file.path) || file.path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
			throw new Error(`Unsafe manifest path: ${String(file.path)}`);
		}
		if (file.path <= previousPath) throw new Error(`Manifest paths must be unique and sorted: ${file.path}`);
		if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) {
			throw new Error(`Invalid size or SHA-256 for manifest entry: ${file.path}`);
		}
		previousPath = file.path;
	}
	const totalBytes = manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0);
	if (manifest.fileCount !== manifest.files.length || manifest.totalBytes !== totalBytes) {
		throw new Error('Manifest fileCount or totalBytes does not match its entries.');
	}
}

export async function verifyManifest(rootDirectory, manifestPath) {
	const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
	validateManifest(manifest);
	const { root, paths } = await collectFiles(rootDirectory);
	assertOutputOutsideRoot(root, manifestPath);
	const actualPaths = new Set(paths.map((entry) => entry.relativePath));
	const expectedPaths = new Set(manifest.files.map((entry) => entry.path));
	const expectedByPath = new Map(manifest.files.map((entry) => [entry.path, entry]));
	const missing = [...expectedPaths].filter((entry) => !actualPaths.has(entry));
	const extra = [...actualPaths].filter((entry) => !expectedPaths.has(entry));
	const mismatched = [];
	for (const entry of paths) {
		if (!expectedPaths.has(entry.relativePath)) continue;
		const expected = expectedByPath.get(entry.relativePath);
		const actual = await hashFile(entry.absolutePath);
		if (actual.sizeBytes !== expected.sizeBytes || actual.sha256 !== expected.sha256) mismatched.push(entry.relativePath);
	}
	if (missing.length || extra.length || mismatched.length) {
		throw new Error(JSON.stringify({ status: 'failed', missing, extra, mismatched }));
	}
	return {
		status: 'verified',
		fileCount: manifest.fileCount,
		totalBytes: manifest.totalBytes,
		manifestSha256: createHash('sha256').update(await readFile(manifestPath)).digest('hex'),
	};
}

function parseArguments(argv) {
	const [command, ...args] = argv;
	const options = {};
	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index];
		if (argument === '--root' || argument === '--output' || argument === '--manifest') {
			const value = args[index + 1];
			if (!value || value.startsWith('--')) throw new Error(`Expected a value after ${argument}`);
			options[argument.slice(2)] = value;
			index += 1;
		} else {
			throw new Error(`Unknown argument: ${argument}`);
		}
	}
	if (!['create', 'verify'].includes(command)) throw new Error('Usage: node scripts/source_capture_manifest.mjs <create|verify> --root <directory> --output <manifest> | --manifest <manifest>');
	if (!options.root) throw new Error('Required argument missing: --root');
	if (command === 'create' && !options.output) throw new Error('Required argument missing: --output');
	if (command === 'verify' && !options.manifest) throw new Error('Required argument missing: --manifest');
	return { command, options };
}

async function main() {
	const { command, options } = parseArguments(process.argv.slice(2));
	const result = command === 'create'
		? await createManifest(options.root, options.output)
		: await verifyManifest(options.root, options.manifest);
	console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
