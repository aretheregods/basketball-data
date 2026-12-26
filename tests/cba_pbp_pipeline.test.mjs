process.env.NODE_ENV = 'test';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { CbaScraper } from '../src/scrapers/cba/CbaScraper.mjs';
import {
	classifyCbaText,
	parseCbaClockToSeconds,
	formatCbaClock,
	calculateGameSecondsRemaining,
	CBA_ADMIN_EVENT_TYPES,
	transformCbaPbp,
	deriveCbaPeriodStartLineup,
	resolveCbaPeriodStartLineups,
	detectCbaDeletedBreakRows,
	normalizeCbaListRow,
} from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';
import { normalizeCbaSupplement } from '../src/scrapers/cba/providers/CbaSupplementProvider.mjs';
import { buildCbaPlayerCrosswalk } from '../src/scrapers/cba/providers/CbaPlayerCrosswalk.mjs';
import { validateSchema } from '../src/utils/schema_validator.mjs';
import { extractStage } from '../src/stages/1-extract.mjs';
import { transformStage } from '../src/stages/2-transform.mjs';
import { loadStage, initDatabase } from '../src/stages/3-load.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const league = 'cba_pbp_test';
const year = '2024';
const game1 = 'CBA2024_20001';
const game2 = 'CBA2024_20002';

const testRawDir = path.resolve(`data/raw/${league}/pbp/${year}`);
const testTransformedRoot = path.resolve(`data/transformed/${league}`);
const testDbPath = path.resolve(`data/SQL/${league.toUpperCase()}.sqlite`);

async function cleanTestArtifacts() {
	await fs.rm(path.resolve('data/raw', league), { recursive: true, force: true });
	await fs.rm(testTransformedRoot, { recursive: true, force: true });
	await fs.rm(testDbPath, { force: true });
	await fs.rm(path.resolve(`${testDbPath}-wal`), { force: true });
	await fs.rm(path.resolve(`${testDbPath}-shm`), { force: true });
}

test.before(cleanTestArtifacts);
test.after(cleanTestArtifacts);

test.describe('CBA PBP Unit Tests', () => {
	test('CBA_ADMIN_EVENT_TYPES should contain administrative event types', () => {
		for (const admin of ['SUB', 'TIMEOUT', 'JUMP_BALL']) {
			assert.ok(CBA_ADMIN_EVENT_TYPES.has(admin), `${admin} should be administrative`);
		}
		assert.ok(!CBA_ADMIN_EVENT_TYPES.has('2FGM'));
		assert.ok(!CBA_ADMIN_EVENT_TYPES.has('FTM'));
	});

	test('classifyCbaText should parse core play types', () => {
		const names = ['胡明轩', '韩德君', '赵继伟', '张镇麟', '马尚·布鲁克斯', '付豪', '徐杰', '杜润旺', '黄荣奇', '徐昕', '弗格', '程帅澎'];
		assert.deepEqual(classifyCbaText('胡明轩和韩德君跳球，广东东阳光队得到球权', names), [{ action: 'JUMP_BALL', player: null, secondary: null }]);
		assert.deepEqual(classifyCbaText('胡明轩带球上篮得分', names), [{ action: '2FGM', player: '胡明轩', secondary: null }]);
		assert.deepEqual(classifyCbaText('张镇麟助攻赵继伟三分投篮得分', names), [
			{ action: '3FGM', player: '赵继伟', secondary: null },
			{ action: 'AST', player: '张镇麟', secondary: '赵继伟' }
		]);
		assert.deepEqual(classifyCbaText('马尚·布鲁克斯跳投不中，付豪获得防守篮板', names), [
			{ action: '2FGA', player: '马尚·布鲁克斯', secondary: null },
			{ action: 'DRB', player: '付豪', secondary: null }
		]);
		assert.deepEqual(classifyCbaText('徐杰接到胡明轩的助攻，带球上篮得分', names), [
			{ action: '2FGM', player: '徐杰', secondary: null },
			{ action: 'AST', player: '胡明轩', secondary: '徐杰' }
		]);
		assert.deepEqual(classifyCbaText('赵继伟失误，被胡明轩断下', names), [
			{ action: 'TOV', player: '赵继伟', secondary: null },
			{ action: 'STL', player: '胡明轩', secondary: '赵继伟' }
		]);
		assert.deepEqual(classifyCbaText('马尚·布鲁克斯三分跳投不中，辽宁本钢队获得防守篮板', names), [
			{ action: '3FGA', player: '马尚·布鲁克斯', secondary: null },
			{ action: 'DRB', player: '辽宁本钢队', secondary: null }
		]);
		assert.deepEqual(classifyCbaText('马尚·布鲁克斯三分跳投不中，杜润旺抢到进攻篮板', names), [
			{ action: '3FGA', player: '马尚·布鲁克斯', secondary: null },
			{ action: 'ORB', player: '杜润旺', secondary: null }
		]);
		assert.deepEqual(classifyCbaText('徐杰两罚，第一罚命中', names), [{ action: 'FTM', player: '徐杰', secondary: null }]);
		assert.deepEqual(classifyCbaText('徐杰两罚，第二罚不中，付豪获得防守篮板', names), [
			{ action: 'FTA', player: '徐杰', secondary: null },
			{ action: 'DRB', player: '付豪', secondary: null }
		]);
		assert.deepEqual(classifyCbaText('徐杰三罚，第三罚命中，胡明轩的助攻', names), [
			{ action: 'FTM', player: '徐杰', secondary: null },
			{ action: 'AST', player: '胡明轩', secondary: '徐杰' }
		]);
		assert.deepEqual(classifyCbaText('程帅澎一罚命中', names), [{ action: 'FTM', player: '程帅澎', secondary: null }]);
		assert.deepEqual(classifyCbaText('程帅澎一罚不中，韩德君获得进攻篮板', names), [
			{ action: 'FTA', player: '程帅澎', secondary: null },
			{ action: 'ORB', player: '韩德君', secondary: null }
		]);
		assert.deepEqual(classifyCbaText('技术犯规罚球，胡明轩罚球命中', names), [{ action: 'FTM', player: '胡明轩', secondary: null }]);
		assert.deepEqual(classifyCbaText('恶意犯规罚球，赵继伟罚球不中', names), [{ action: 'FTA', player: '赵继伟', secondary: null }]);
		assert.deepEqual(classifyCbaText('赵继伟失误，踩线', names), [{ action: 'TOV', player: '赵继伟', secondary: null }]);
		assert.deepEqual(classifyCbaText('黄荣奇传球失误', names), [{ action: 'TOV', player: '黄荣奇', secondary: null }]);
		assert.deepEqual(classifyCbaText('黄荣奇走步', names), [{ action: 'TOV', player: '黄荣奇', secondary: null }]);
		assert.deepEqual(classifyCbaText('黄荣奇24秒违例', names), [{ action: 'TOV', player: '黄荣奇', secondary: null }]);
		assert.deepEqual(classifyCbaText('付豪进攻犯规 (徐昕造成了犯规)', names), [{ action: 'FOUL', player: '付豪', secondary: '徐昕' }]);
		assert.deepEqual(classifyCbaText('赵继伟个人犯规', names), [{ action: 'FOUL', player: '赵继伟', secondary: null }]);
		assert.deepEqual(classifyCbaText('张镇麟跳投，被韩德君盖掉，赵继伟获得防守篮板', names), [
			{ action: '2FGA', player: '张镇麟', secondary: null },
			{ action: 'BLK', player: '韩德君', secondary: '张镇麟' },
			{ action: 'DRB', player: '赵继伟', secondary: null }
		]);
		assert.deepEqual(classifyCbaText('张镇麟扣飞', names), [{ action: '2FGA', player: '张镇麟', secondary: null }]);
		assert.deepEqual(classifyCbaText('辽宁本钢队获得防守篮板', names), [{ action: 'TEAM_REB', player: null, secondary: null }]);
		assert.deepEqual(classifyCbaText('广东东阳光队常规暂停', names), [{ action: 'TIMEOUT', player: null, secondary: null }]);
		assert.deepEqual(classifyCbaText('广东东阳光队换人，黄荣奇换下了胡明轩', names), [{ action: 'SUB', player: '黄荣奇', secondary: '胡明轩' }]);
	});

	test('transformCbaPbp resolves a full actor name to a unique roster suffix for substitutions', () => {
		const players = [
			...['甲', '乙', '丙', '丁', '戊'].map((cnAlias, index) => ({ playerId: `h${index + 1}`, cnAlias, gameStart: 1, side: 'home' })),
			{ playerId: 'h6', cnAlias: '杨', gameStart: 0, side: 'home' },
			...['A', 'B', 'C', 'D', 'E'].map((cnAlias, index) => ({ playerId: `a${index + 1}`, cnAlias, gameStart: 1, side: 'away' })),
		];
		const row = (minutes, seconds, text, playerCNNames, homeScore = 0) => ({
			quarterNum: 1, minutes, seconds, textualFormat: text, playerCNNames, type: 1, homeScore, visitorScore: 0,
		});
		const result = transformCbaPbp('CBA2026_alias', {
			homeTeamId: 'home', awayTeamId: 'away', players,
			events: [
				row(8, 0, '主队换人，卡梅隆·杨换下了甲', ['卡梅隆·杨', '甲']),
				row(7, 0, '卡梅隆·杨带球上篮得分', ['卡梅隆·杨'], 2),
				row(6, 0, '主队换人，甲换下了卡梅隆·杨', ['甲', '卡梅隆·杨'], 2),
				row(5, 0, '乙带球上篮得分', ['乙'], 2),
			],
		}, null, { home: ['h1', 'h2', 'h3', 'h4', 'h5'], away: ['a1', 'a2', 'a3', 'a4', 'a5'] });
		const subs = result.events.filter((event) => event.event_type === 'SUB');
		assert.deepEqual(subs.map((event) => [event.player_id, event.secondary_player_id]), [['h6', 'h1'], ['h1', 'h6']]);
		const lineups = result.stints.map((stint) => JSON.parse(stint.home_lineup_hash));
		assert.ok(lineups.some((lineup) => lineup.includes('h6') && !lineup.includes('h1')));
		assert.ok(lineups.some((lineup) => !lineup.includes('h6') && lineup.includes('h1')));
	});

	test('transformCbaPbp leaves ambiguous roster suffixes unresolved', () => {
		const players = [
			...['甲', '乙', '丙', '丁', '戊'].map((cnAlias, index) => ({ playerId: `h${index + 1}`, cnAlias, gameStart: 1, side: 'home' })),
			{ playerId: 'h6', cnAlias: '杨', gameStart: 0, side: 'home' },
			{ playerId: 'h7', cnAlias: '隆杨', gameStart: 0, side: 'home' },
			...['A', 'B', 'C', 'D', 'E'].map((cnAlias, index) => ({ playerId: `a${index + 1}`, cnAlias, gameStart: 1, side: 'away' })),
		];
		const result = transformCbaPbp('CBA2026_ambiguous_alias', {
			homeTeamId: 'home', awayTeamId: 'away', players,
						events: [{ quarterNum: 1, minutes: 8, seconds: 0, textualFormat: '主队换人，卡梅隆·杨换下了甲', playerCNNames: ['卡梅隆·杨', '甲'], type: 1, homeScore: 0, visitorScore: 0 }],
		}, null, { home: ['h1', 'h2', 'h3', 'h4', 'h5'], away: ['a1', 'a2', 'a3', 'a4', 'a5'] });
		const substitution = result.events.find((event) => event.event_type === 'SUB');
		assert.equal(substitution.player_id, null);
		assert.equal(substitution.secondary_player_id, 'h1');
		// An unresolved entering player cannot shrink the five; the last valid five stays.
		assert.equal(JSON.parse(result.stints.at(-1).home_lineup_hash).length, 5);
	});

	test('CBA lineups seed only from a valid five-per-side box-score context', () => {
		// The PBP roster's `gameStart` is a season-level flag: here it would seed nine players
		// per side. Only the injected context may define a lineup.
		const players = [
			...['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬'].map((cnAlias, index) => ({ playerId: `h${index + 1}`, cnAlias, gameStart: 1, side: 'home' })),
			...['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'].map((cnAlias, index) => ({ playerId: `a${index + 1}`, cnAlias, gameStart: 1, side: 'away' })),
		];
		const events = [{ quarterNum: 1, minutes: 8, seconds: 0, textualFormat: '甲带球上篮得分', playerCNNames: ['甲'], type: 1, homeScore: 2, visitorScore: 0 }];
		const seeded = transformCbaPbp('CBA2026_context', { homeTeamId: 'home', awayTeamId: 'away', players, events },
			null, { home: ['h1', 'h2', 'h3', 'h4', 'h5'], away: ['a1', 'a2', 'a3', 'a4', 'a5'] });
		for (const stint of seeded.stints) {
			assert.equal(JSON.parse(stint.home_lineup_hash).length, 5);
			assert.equal(JSON.parse(stint.away_lineup_hash).length, 5);
		}
		// A malformed context (four players) seeds nothing rather than a partial lineup.
		const malformed = transformCbaPbp('CBA2026_context_bad', { homeTeamId: 'home', awayTeamId: 'away', players, events },
			null, { home: ['h1', 'h2', 'h3', 'h4'], away: ['a1', 'a2', 'a3', 'a4', 'a5'] });
		for (const stint of malformed.stints) {
			assert.equal(JSON.parse(stint.home_lineup_hash).length, 0);
			assert.equal(JSON.parse(stint.away_lineup_hash).length, 0);
		}
	});

	test('deriveCbaPeriodStartLineup only returns a uniquely determined five', () => {
		const candidates = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
		// Unique: the four removals pin h1-h4 and the fifth slot is the only unused player.
		assert.deepEqual(
			deriveCbaPeriodStartLineup([['x1', 'h1'], ['x2', 'h2'], ['x3', 'h3'], ['x4', 'h4']], new Set(['h1', 'h2', 'h3', 'h4', 'h5']), [...candidates, 'x1', 'x2', 'x3', 'x4']),
			['h1', 'h2', 'h3', 'h4', 'h5'],
		);
		// Several valid sets: the least-change set wins.
		assert.deepEqual(
			deriveCbaPeriodStartLineup([['x1', 'h1']], new Set(['h1', 'h2', 'h3', 'h4', 'h5']), [...candidates, 'x1']),
			['h1', 'h2', 'h3', 'h4', 'h5'],
		);
		// Equidistant valid sets are unresolvable and seed nothing.
		assert.equal(
			deriveCbaPeriodStartLineup([['x1', 'h1']], new Set(['a', 'b', 'c', 'd', 'e']), [...candidates, 'x1']),
			null,
		);
		// A feed that removes the same player twice is reduced: the second row cannot
		// apply, so the least-changed five still seeds the period.
		assert.deepEqual(
			deriveCbaPeriodStartLineup([['x1', 'h1'], ['x2', 'h1']], new Set(['h1', 'h2', 'h3', 'h4', 'h5']), [...candidates, 'x1', 'x2']),
			['h1', 'h2', 'h3', 'h4', 'h5'],
		);
	});

	test('normalizeCbaListRow maps the rich feed row to the filterPage shape', () => {
		const row = {
			playerCNName1: '刘铮', playerCNName2: '李添荣', playerCNName3: null,
			teamID1: 29125, textualFormat: '上海久事队换人，刘铮换下了李添荣', minutes: 3, seconds: 0,
		};
		assert.deepEqual(normalizeCbaListRow(row, { homeTeamId: '29124', awayTeamId: '29125' }), {
			...row, playerCNNames: ['刘铮', '李添荣'], type: 2,
		});
		assert.deepEqual(
			normalizeCbaListRow({ ...row, teamID1: 29124 }, { homeTeamId: '29124', awayTeamId: '29125' }).playerCNNames,
			['刘铮', '李添荣'],
		);
		assert.equal(normalizeCbaListRow({ ...row, teamID1: 29124 }, { homeTeamId: '29124', awayTeamId: '29125' }).type, 1);
	});

	test('detectCbaDeletedBreakRows reports the row deleted at each period break', () => {
		const row = (sequenceNum, textualFormat) => ({ sequenceNum, textualFormat });
		const rows = [
			row(85, '第1节结束'),
			row(87, '第2节开始'),
			row(100, '第2节结束'),
			row(101, '第3节开始'),
			row(120, '第4节结束'),
			row(122, '加时赛开始'),
			row(140, '第2节结束'),
		];
		// A filterPage payload carries no sequenceNum and detects nothing.
		assert.deepEqual(detectCbaDeletedBreakRows([{ textualFormat: '第1节结束' }, { textualFormat: '第2节开始' }]), []);
		assert.deepEqual(detectCbaDeletedBreakRows(rows), [{ period: 1, sequence: 85, missing: 1 }]);
	});

	test('transformCbaPbp drops impossible swap rows before the exposure gate', () => {
		const home = ['h1', 'h2', 'h3', 'h4', 'h5'];
		const away = ['a1', 'a2', 'a3', 'a4', 'a5'];
		const names = {
			h1: '甲一', h2: '甲二', h3: '甲三', h4: '甲四', h5: '甲五', h6: '甲六',
			a1: '乙一', a2: '乙二', a3: '乙三', a4: '乙四', a5: '乙五',
		};
		const players = [
			...['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((id) => ({ playerId: id, cnAlias: names[id], side: 'home' })),
			...away.map((id) => ({ playerId: id, cnAlias: names[id], side: 'away' })),
		];
		const rows = [
			{ quarterNum: 1, minutes: 10, seconds: 0, type: 1, playerCNNames: ['甲一', '甲六'], textualFormat: '甲一和甲六跳球，甲队得到球权', homeScore: 0, visitorScore: 0 },
			// 甲一 is already on court, so this row repeats a substitution: dropped.
			{ quarterNum: 1, minutes: 9, seconds: 0, type: 1, playerCNNames: ['甲一', '甲二'], textualFormat: '甲队换人，甲一换下了甲二', homeScore: 0, visitorScore: 0 },
			{ quarterNum: 1, minutes: 8, seconds: 0, type: 1, playerCNNames: ['甲六'], textualFormat: '甲六带球上篮得分', homeScore: 2, visitorScore: 0 },
			{ quarterNum: 2, minutes: 10, seconds: 0, type: 1, playerCNNames: ['甲六', '甲一'], textualFormat: '甲队换人，甲六换下了甲一', homeScore: 2, visitorScore: 0 },
		];
		const context = {
			home, away,
			rosterByTeam: { home: [...home, 'h6'], away },
			rosterBySide: { home: [...home, 'h6'], away },
		};
		const result = transformCbaPbp('CBA2024_29999', {
			homeTeamId: '1', awayTeamId: '2', players, events: rows,
		}, 'CBA2024', context);
		// The impossible row is counted for the gate.
		assert.equal(result.diagnostics.substitutionsDropped, 1);
		assert.ok(!result.events.some((event) => event.event_type === 'SUB'
			&& event.player_id === 'h1' && event.secondary_player_id === 'h2'));
		// The later period still starts from the carried five; its valid row applies.
		assert.ok(result.stints.length > 0);
		const secondPeriod = result.stints.filter((stint) => Number(stint.period) === 2);
		assert.deepEqual(JSON.parse(secondPeriod[0].home_lineup_hash), ['h2', 'h3', 'h4', 'h5', 'h6']);
		assert.equal(secondPeriod[0].period, 2);
		// The reduced Q1 row leaves the whole first period with one five.
		assert.deepEqual(JSON.parse(result.stints[0].home_lineup_hash), home);
	});

	test('buildCbaPlayerCrosswalk matches dot variants and keeps duplicates explicit', () => {
		const canonicalRows = [
			{ playerId: 'c1', playerName: '马尚·布鲁克斯', teamId: 't1' },
			{ playerId: 'c2', playerName: '赵继伟', teamId: 't1' },
			{ playerId: 'c3', playerName: '付豪', teamId: 't1' },
		];
		const supplement = normalizeCbaSupplement({
			source: 'hupu',
			sourceCaptureSha256: 'abc',
			periods: [{ period: 2, home: ['c1', 'c2', 'c3', 'c4', 'c5'], away: ['d1', 'd2', 'd3', 'd4', 'd5'] }],
			players: [
				{ providerId: 'p1', name: '马尚布鲁克斯', teamId: 't1' },
				{ providerId: 'p2', name: '赵继伟', teamId: 't1' },
				{ providerId: 'p3', name: '赵继伟', teamId: 't1' },
				{ providerId: 'p4', name: '郭艾伦', teamId: 't1' },
			],
		}, 'CBA2024_1');
		const crosswalk = buildCbaPlayerCrosswalk({
			gameId: 'CBA2024_1', seasonId: '2024', homeTeamId: 't1', awayTeamId: 't2',
			canonicalRows, supplement,
		});
		assert.deepEqual(crosswalk.summary, { rows: 5, verified: 1, unmatched: 2, ambiguous: 2 });
		assert.equal(crosswalk.rows.find((row) => row.provider_player_id === 'p1').mapping_status, 'verified_exact_name');
	});

	test('resolveCbaPeriodStartLineups accepts only the assignment both box targets pin', () => {
		const lineup = ['h1', 'h2', 'h3', 'h4', 'h5'];
		const roster = [...lineup, ...['a1', 'a2', 'a3', 'a4', 'a5']];
		const upTime = new Map(roster.map((id) => [id, 1200]));
		const plusMinus = new Map(roster.map((id) => [id, 0]));
		const input = {
			periods: [1, 2],
			eventsByPeriod: new Map([[1, []], [2, []]]),
			starters: { home: lineup, away: ['a1', 'a2', 'a3', 'a4', 'a5'] },
			rosterBySide: { home: lineup, away: ['a1', 'a2', 'a3', 'a4', 'a5'] },
			upTimeByPlayer: upTime,
			plusMinusByPlayer: plusMinus,
		};
		const resolved = resolveCbaPeriodStartLineups(input);
		assert.deepEqual(resolved?.get(2)?.home, lineup);
		assert.deepEqual(resolved?.get(2)?.away, ['a1', 'a2', 'a3', 'a4', 'a5']);

		// Plus/minus is a constraint, not decoration: a target no simulated five reaches
		// rejects the assignment even though upTime alone would accept it.
		assert.equal(resolveCbaPeriodStartLineups({
			...input,
			plusMinusByPlayer: new Map(roster.map((id) => [id, 5])),
		}), null);

		// A missing or non-numeric target must not be guessed around.
		const missing = new Map(upTime);
		missing.delete('h5');
		assert.equal(resolveCbaPeriodStartLineups({ ...input, upTimeByPlayer: missing }), null);
	});

	test('resolveCbaPeriodStartLineups prefers a five that replays the log cleanly', () => {
		// A break substitution is written at the period's opening clock, so it moves the
		// five without consuming time. Carrying the previous five and seating the
		// re-derived one then both reproduce the box minutes: only the five that applies
		// the row is a candidate, and the other must not turn that into a tie.
		const home = ['h1', 'h2', 'h3', 'h4', 'h5'];
		const away = ['a1', 'a2', 'a3', 'a4', 'a5'];
		const upTime = new Map([
			...home.map((id, index) => [id, index === 0 ? 600 : 1200]),
			['h6', 600],
			...away.map((id) => [id, 1200]),
		]);
		const resolved = resolveCbaPeriodStartLineups({
			periods: [1, 2],
			eventsByPeriod: new Map([
				[1, []],
				[2, [{ kind: 'sub', secs: 600, side: 'home', inId: 'h6', outId: 'h1' }]],
			]),
			starters: { home, away },
			rosterBySide: { home: [...home, 'h6'], away },
			upTimeByPlayer: upTime,
			plusMinusByPlayer: new Map([...upTime.keys()].map((id) => [id, 0])),
		});
		assert.deepEqual(resolved?.get(2)?.home, home);
	});

	test('CBA period breaks re-seed from the derived five', () => {
		const players = [
			...['甲', '乙', '丙', '丁', '戊', '己'].map((cnAlias, index) => ({ playerId: `h${index + 1}`, cnAlias, gameStart: 0, side: 'home' })),
			...['A', 'B', 'C', 'D', 'E'].map((cnAlias, index) => ({ playerId: `a${index + 1}`, cnAlias, gameStart: 0, side: 'away' })),
		];
		const row = (quarterNum, minutes, seconds, text, playerCNNames, homeScore) => ({
			quarterNum, minutes, seconds, textualFormat: text, playerCNNames, type: 1, homeScore, visitorScore: 0,
		});
		const result = transformCbaPbp('CBA2026_break', {
			homeTeamId: 'home', awayTeamId: 'away', players,
			events: [
				row(1, 9, 0, '甲带球上篮得分', ['甲'], 2),
				// The feed never records the break: Q2 starts with 己 on court, so the derived five
				// must seat 己 instead of the carried 乙.
				row(2, 9, 50, '丙带球上篮得分', ['丙'], 4),
				row(2, 9, 0, '主队换人，乙换下了己', ['乙', '己'], 4),
			],
		}, null, {
			home: ['h1', 'h2', 'h3', 'h4', 'h5'],
			away: ['a1', 'a2', 'a3', 'a4', 'a5'],
			rosterByTeam: {
				home: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
				away: ['a1', 'a2', 'a3', 'a4', 'a5'],
			},
		});
		const secondPeriod = result.stints.filter((stint) => Number(stint.period) === 2);
		assert.ok(secondPeriod.length >= 2);
		assert.deepEqual(JSON.parse(secondPeriod[0].home_lineup_hash), ['h1', 'h3', 'h4', 'h5', 'h6']);
		assert.deepEqual(JSON.parse(secondPeriod[1].home_lineup_hash), ['h1', 'h2', 'h3', 'h4', 'h5']);
	});

	test('CBA stints anchor to the period boundaries the feed declares', () => {
		const players = [
			...['甲', '乙', '丙', '丁', '戊'].map((cnAlias, index) => ({ playerId: `h${index + 1}`, cnAlias, gameStart: 1, side: 'home' })),
			...['A', 'B', 'C', 'D', 'E'].map((cnAlias, index) => ({ playerId: `a${index + 1}`, cnAlias, gameStart: 1, side: 'away' })),
		];
		const row = (quarterNum, minutes, seconds, text, playerCNNames, homeScore) => ({
			quarterNum, minutes, seconds, textualFormat: text, playerCNNames, type: 1, homeScore, visitorScore: 0,
		});
		const result = transformCbaPbp('CBA2026_edges', {
			homeTeamId: 'home', awayTeamId: 'away', players,
			events: [
				row(1, 9, 30, '甲带球上篮得分', ['甲'], 2),
				row(1, 0, 30, '乙带球上篮得分', ['乙'], 4),
				row(2, 9, 0, '甲带球上篮得分', ['甲'], 6),
			],
		}, null, { home: ['h1', 'h2', 'h3', 'h4', 'h5'], away: ['a1', 'a2', 'a3', 'a4', 'a5'] });
		for (const period of [1, 2]) {
			const stints = result.stints.filter((stint) => Number(stint.period) === period);
			assert.ok(stints.length > 0);
			assert.equal(stints.reduce((sum, stint) => sum + Number(stint.duration_seconds), 0), 600);
			assert.equal(stints[0].start_clock, '10:00');
			assert.equal(stints.at(-1).end_clock, '0:00');
		}
	});

	test('parseCbaClockToSeconds should parse feed split clocks', () => {
		assert.equal(parseCbaClockToSeconds(9, 45), 585);
		assert.equal(parseCbaClockToSeconds(0, 19), 19);
		assert.equal(parseCbaClockToSeconds(10, 0), 600);
		assert.equal(parseCbaClockToSeconds(null, undefined), 0);
		assert.equal(parseCbaClockToSeconds('abc', 5), 5);
	});

	test('formatCbaClock should format M:SS/MM:SS strings', () => {
		assert.equal(formatCbaClock(10, 0), '10:00');
		assert.equal(formatCbaClock(0, 19), '0:19');
		assert.equal(formatCbaClock(-1, 75), '0:59');
	});

	test('calculateGameSecondsRemaining should count down FIBA quarters and report OT clocks', () => {
		assert.equal(calculateGameSecondsRemaining(1, 600), 2400);
		assert.equal(calculateGameSecondsRemaining(2, 600), 1800);
		assert.equal(calculateGameSecondsRemaining(4, 0), 0);
		assert.equal(calculateGameSecondsRemaining(5, 300), 300);
		assert.equal(calculateGameSecondsRemaining(7, 120), 120);
	});
});

test('Tencent live text identifies games by the official schedule id', async () => {
	const { tencentMatchId, extractTencentBreakSubstitutions } = await import(
		'../src/scrapers/cba/providers/TencentCbaTextProvider.mjs'
	);
	assert.equal(tencentMatchId('100110655'), '100008:100110655');

	const events = [
		{ quarter: '1', quarterTime: '10:00', content: '第1节开始' },
		{ quarter: '1', quarterTime: '10:00', content: '上海久事队换人，刘礼嘉上场，换下张镇麟' },
		{ quarter: '1', quarterTime: '09:41', content: '约翰逊带球上篮不中' },
		{ quarter: '1', quarterTime: '09:09', content: '深圳马可波罗队换人，贺希宁换下了卢鹏羽' },
		{ quarter: '2', quarterTime: '10:00', content: '第2节开始' },
		{ quarter: '2', quarterTime: '10:00', content: '深圳马可波罗队换人，吴铠博上场，换下冯熙瑞' },
		{ quarter: '2', quarterTime: '09:09', content: '深圳马可波罗队换人，容子峰换下了约翰逊' },
		{ quarter: '5', quarterTime: '05:00', content: '上海久事队换人，闫鹏飞换下王哲林' },
	];
	const rows = extractTencentBreakSubstitutions(events);
	assert.deepEqual(rows, [
		{ period: 2, inName: '吴铠博', outName: '冯熙瑞', clock: '10:00' },
		{ period: 5, inName: '闫鹏飞', outName: '王哲林', clock: '05:00' },
	]);
});

test('Tencent supplement harvest dry-run plans without network or writes', async () => {
	const os = await import('node:os');
	const { DatabaseSync } = await import('node:sqlite');
	const { harvestCbaTencentSupplements } = await import(
		'../scripts/harvest_cba_tencent_supplements.mjs'
	);
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cba-supplement-dry-'));
	const databasePath = path.join(directory, 'cba.sqlite');
	const db = new DatabaseSync(databasePath);
	try {
		db.exec(`
			CREATE TABLE games (id TEXT PRIMARY KEY, season_id TEXT, game_state TEXT,
				game_date TEXT, home_team_id TEXT, away_team_id TEXT);
			CREATE TABLE player_game_stats (game_id TEXT, player_id TEXT, player_name TEXT,
				team_id TEXT, start_position TEXT, up_time REAL, plus_minus REAL);
		`);
		db.prepare(`INSERT INTO games (id, season_id, game_state, game_date, home_team_id, away_team_id)
			VALUES (?, '2026', 'final', '2026-12-01', 'home', 'away')`).run('CBA2026_100110655');
		db.prepare(`INSERT INTO player_game_stats (game_id, player_id, player_name, team_id,
			start_position, up_time, plus_minus) VALUES (?, ?, ?, ?, ?, ?, ?)`)
			.run('CBA2026_100110655', '1', '球员甲', 'home', '1', 2400, 1);
	} finally {
		db.close();
	}
	try {
		const report = await harvestCbaTencentSupplements({
			season: '2026', dryRun: true, databasePath,
		});
		assert.equal(report.dryRun, true);
		assert.equal(report.planned, 1);
		assert.deepEqual(report.plan, ['CBA2026_100110655']);
		assert.equal(report.processed, 0);
		assert.equal(report.written, 0);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});
