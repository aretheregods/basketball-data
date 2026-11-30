#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { transformStage } from '../src/stages/2-transform.mjs';
import { loadStage } from '../src/stages/3-load.mjs';
import { auditEuropePlayerBox } from './audit_europe_player_box_reconciliation.mjs';

export async function verifyEuropePlayerBoxScratchRebuild(season = '2026') {
	const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'europe-player-box-verify-'));
	const databaseDirectory = path.join(scratchRoot, 'db');
	const outputDirectory = path.join(scratchRoot, 'transformed');
	const rawDirectory = path.resolve('data/raw/europe', String(season));
	const pipelineLogs = [];
	const originalLog = console.log;
	const originalWarn = console.warn;
	try {
		console.log = (...values) => pipelineLogs.push(values.map(String).join(' '));
		console.warn = (...values) => pipelineLogs.push(values.map(String).join(' '));
		const transformed = await transformStage('europe', season, {
			competitions: 'euroleague,eurocup', outputDirectory,
		});
		await loadStage('europe', season, transformed, {
			competitions: 'euroleague,eurocup', databaseDirectory,
		});
	} finally {
		console.log = originalLog;
		console.warn = originalWarn;
	}
	const reports = ['euroleague', 'eurocup'].map((league) => {
		const databasePath = path.join(databaseDirectory, `${league.toUpperCase()}.sqlite`);
		const report = auditEuropePlayerBox(league, season, rawDirectory, databasePath);
		const failures = Object.entries(report.comparison.fields).filter(([, field]) =>
			field.different > 0 || field.sourceMissing > 0 || field.databaseMissing > 0);
		if (report.comparison.matchedRows !== report.comparison.sourceRows
			|| report.comparison.matchedRows !== report.comparison.databaseRows || failures.length) {
			throw new Error(`${league} scratch reconciliation failed: ${JSON.stringify({
				matched: report.comparison.matchedRows, sourceRows: report.comparison.sourceRows,
				databaseRows: report.comparison.databaseRows, failures,
			})}`);
		}
		return report;
	});
	return { verification: 'passed', season: String(season), scratchRoot, pipelineLogLines: pipelineLogs.length, reports };
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const report = await verifyEuropePlayerBoxScratchRebuild(process.argv[2] || '2026');
	console.log(JSON.stringify(report, null, 2));
}
