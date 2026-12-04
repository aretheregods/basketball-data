#!/usr/bin/env node
// Read-only source probe: does the official CBA feed publish the period-break rows?
//
// `/schedule-eventses/list` is the unfiltered official payload; it carries `sequenceNum`,
// which `filterPage` omits. The sequence numbering skips exactly one row at each period
// break, so the break rows exist upstream but are deleted from every public payload.
// The probe also tries the parameter variants that could expose the deleted row.
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CbaEncryptedApiClient } from '../src/scrapers/cba/CbaEncryptedApiClient.mjs';

const SAMPLE_SIZE = Number(process.argv[2] || 20);
const API_BASE = 'https://data-server.cbaleague.com/api';
const client = new CbaEncryptedApiClient(API_BASE, { 'isEncrypt': 'no', 'content-type': 'application/json' });

/** @param {string} endpoint @param {Record<string, any>} body */
async function post(endpoint, body) {
	return client.request(endpoint, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	}, 1, 500);
}

const databasePath = path.resolve('data/SQL/CBA.sqlite');
const db = new DatabaseSync(databasePath, { readOnly: true });
const games = db.prepare(`
	SELECT id FROM games g
	WHERE game_state='final'
	AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=g.id)
	ORDER BY season_id, id
	LIMIT ?
`).all(SAMPLE_SIZE);
db.close();

const report = {
	generatedAt: new Date().toISOString(),
	source: 'https://data-server.cbaleague.com/api',
	sampleSize: SAMPLE_SIZE,
	games: 0,
	listRows: 0,
	filterPageRows: 0,
	breakGaps: 0,
	gapsOutsideBreaks: 0,
	recoveredBreakRows: 0,
	recoveryProbes: [],
	failures: [],
	perGame: [],
};

for (const game of games) {
	const gameId = String(game.id);
	const [, scheduleId] = gameId.split('_');
	let list;
	let page;
	try {
		list = await post('/schedule-eventses/list', { scheduleId, quarterNum: null });
		page = await post('/schedule-eventses/filterPage?startNum=0', { scheduleId, quarterNum: null });
	} catch (error) {
		report.failures.push({ game: gameId, error: error instanceof Error ? error.message : String(error) });
		continue;
	}
	report.games++;
	const listRows = Array.isArray(list) ? list : [];
	const pageRows = Array.isArray(page?.records) ? page.records : [];
	report.listRows += listRows.length;
	report.filterPageRows += pageRows.length;

	const sorted = [...listRows].sort((a, b) => Number(a.sequenceNum) - Number(b.sequenceNum));
	const gaps = [];
	for (let index = 1; index < sorted.length; index++) {
		const previous = sorted[index - 1];
		const next = sorted[index];
		const gap = Number(next.sequenceNum) - Number(previous.sequenceNum);
		if (gap <= 1) continue;
		const atBreak = /结束$/.test(String(previous.textualFormat ?? ''))
			&& /开始$/.test(String(next.textualFormat ?? ''));
		gaps.push({
			sequence: previous.sequenceNum,
			missing: gap - 1,
			atBreak,
			before: String(previous.textualFormat ?? ''),
			after: String(next.textualFormat ?? ''),
		});
	}
	for (const gap of gaps) {
		if (gap.atBreak) report.breakGaps++;
		else report.gapsOutsideBreaks++;
	}
	report.perGame.push({ game: gameId, listRows: listRows.length, filterPageRows: pageRows.length, gaps });

	// A recovery would surface a row whose sequence number sits inside a gap. The probe
	// covers every public parameter that could select it.
	if (gaps.some((gap) => gap.atBreak)) {
		const breakGap = gaps.find((gap) => gap.atBreak);
		const missingSequences = Array.from({ length: breakGap.missing }, (_, offset) => breakGap.sequence + 1 + offset);
		const variants = [
			['/schedule-eventses/list', { scheduleId, sequenceNum: missingSequences[0] }],
			['/schedule-eventses/list', { scheduleId, startNum: breakGap.sequence }],
			['/schedule-eventses/list', { scheduleId, quarterNum: 2 }],
			['/schedule-eventses/filterPage?startNum=0', { scheduleId, sequenceNum: missingSequences[0] }],
			[`/schedule-eventses/filterPage?startNum=${breakGap.sequence}`, { scheduleId, quarterNum: null }],
			[`/schedule-eventses/detail/${missingSequences[0]}`, { scheduleId }],
			[`/schedule-eventses/getById/${missingSequences[0]}`, { scheduleId }],
		];
		for (const [endpoint, body] of variants) {
			let hit = 0;
			try {
				const result = await post(endpoint, body);
				const rows = Array.isArray(result) ? result : Array.isArray(result?.records) ? result.records : [];
				hit = rows.filter((row) => missingSequences.includes(Number(row?.sequenceNum))).length;
			} catch {
				hit = 0;
			}
			report.recoveredBreakRows += hit;
			report.recoveryProbes.push({ game: gameId, endpoint, body, rowsReturnedInsideGap: hit });
		}
	}
	if (report.games % 5 === 0) console.error(JSON.stringify({ games: report.games, breakGaps: report.breakGaps }));
}

const reportPath = process.argv[3]
	|| `docs/analysis-audits/cba-period-break-rows-${new Date().toISOString().slice(0, 10)}.json`;
await fs.mkdir(path.dirname(path.resolve(reportPath)), { recursive: true });
await fs.writeFile(path.resolve(reportPath), JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify({
	report: reportPath,
	games: report.games,
	listRows: report.listRows,
	filterPageRows: report.filterPageRows,
	breakGaps: report.breakGaps,
	gapsOutsideBreaks: report.gapsOutsideBreaks,
	recoveredBreakRows: report.recoveredBreakRows,
	failures: report.failures.length,
}, null, 2));
