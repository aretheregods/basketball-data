import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditBLeaguePlayerRates, getDefaultInputDirectory } from '../scripts/audit_bleague_player_box_rate_parity.mjs';

test('B.League provider rate audit default input resolves inside basketball-data', () => {
	assert.equal(
		getDefaultInputDirectory(),
		path.resolve(import.meta.dirname, '../data/raw/bleague/pbp/2026'),
	);
});

function team(name, overrides = {}) {
	return {
		Category: 3, PeriodCategory: 18, TeamNameE: name, PlayTime: '200:00',
		Point: 90, PT2M: 20, PT2A: 40, PT3M: 10, PT3A: 30, FTA: 20,
		TO: 12, AS: 20, AST_TO: 1.6666666666666667, EFG: 0.5, TS: 0.5,
		USG: 100, ...overrides,
	};
}

function player(teamName, overrides = {}) {
	return {
		Category: 1, PeriodCategory: 18, TeamNameE: teamName, PlayerID: 'p1',
		PlayTime: '20:00', Point: 20, PT2M: 5, PT2A: 10, PT3M: 2, PT3A: 5,
		FTA: 4, TO: 2, AS: 4, AST_TO: 2, EFG: 8 / 15,
		TS: 20 / (2 * (15 + 0.44 * 4)), USG: 100 * (15 + 0.44 * 4 + 2) * 40 / (20 * (70 + 0.44 * 20 + 12)),
		...overrides,
	};
}

test('B.League provider rate audit compares exact formulas and excludes undefined AST/TO', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bleague-rate-audit-'));
	try {
		const home = [team('Home'), player('Home')];
		const away = [team('Away'), player('Away', {
			PlayerID: 'p2', AST_TO: 0, TO: 0,
			USG: 100 * (15 + 0.44 * 4) * 40 / (20 * (70 + 0.44 * 20 + 12)),
		})];
		fs.writeFileSync(path.join(directory, 'game-1.json'), JSON.stringify({ HomeBoxscores: home, AwayBoxscores: away }));
		const report = auditBLeaguePlayerRates(directory);
		assert.equal(report.games, 1);
		assert.equal(report.teamRows, 2);
		assert.equal(report.playerRows, 2);
		assert.equal(report.metrics.efg.compared, 2);
		assert.equal(report.metrics.efg.maxAbsoluteError, 0);
		assert.equal(report.metrics.ts.maxAbsoluteError, 0);
		assert.equal(report.metrics.usage.maxAbsoluteError, 0);
		assert.equal(report.metrics.assistsPerTurnover.compared, 1);
		assert.equal(report.undefinedASTTOProviderZeroRows, 1);
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test('B.League provider rate audit surfaces low-minute USG residuals without clipping them', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bleague-rate-audit-'));
	try {
		const home = [team('Home'), player('Home', { PlayTime: '00:03', USG: 900 })];
		const away = [team('Away'), player('Away', { PlayerID: 'p2' })];
		fs.writeFileSync(path.join(directory, 'game-1.json'), JSON.stringify({ HomeBoxscores: home, AwayBoxscores: away }));
		const report = auditBLeaguePlayerRates(directory);
		assert.ok(report.metrics.usage.maxAbsoluteError > 1);
		assert.equal(report.metrics.usage.largeResiduals[0]?.playerId, 'p1');
		assert.equal(report.metrics.usage.largeResiduals[0]?.playTime, '00:03');
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});
