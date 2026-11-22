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
} from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';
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