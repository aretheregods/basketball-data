import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { planRefresh } from '../scripts/refresh_local.mjs';

const NOW = new Date('2026-12-19T12:00:00Z');

/**
 * @description Builds one published slate row.
 * @param {Record<string, any>} overrides - Row fields to replace.
 * @returns {Record<string, any>} Slate row.
 */
function game(overrides = {}) {
	return {
		league: 'BLEAGUE',
		gameId: 'BLEAGUE2026_1',
		date: '2026-12-19',
		scheduledStart: '2026-12-19T11:00:00Z',
		gameState: 'scheduled',
		liveGameState: { state: 'pre' },
		...overrides,
	};
}

/**
 * @description Fake gate reads for every product league, with WNBA stale and CBA settled.
 * @param {{failCode?: string}} [options]
 * @returns {{readSlates: Function, readFreshnessImpl: Function}} Injected readers.
 */
function fakeGate({ failCode } = {}) {
	return {
		readSlates: async ({ code }) => {
			if (code === failCode) throw new Error(`${code} /dates answered 503`);
			if (code === 'BLEAGUE') return [game({ gameState: 'live' })];
			if (code === 'WNBA') {
				// Stale unresolved row from a season that finished long ago.
				return [game({ league: 'WNBA', gameId: 'WNBA2026_1', date: '2026-11-20', scheduledStart: '2026-11-20T23:00:00Z' })];
			}
			if (code === 'CBA') return [game({ league: 'CBA', gameState: 'final' })];
			return [];
		},
		readFreshnessImpl: async ({ code }) => {
			if (code === 'WNBA') {
				return { newestGameDate: '2026-11-20', newestFinalDate: '2026-11-20', games: 175, finals: 175 };
			}
			if (code === 'BLEAGUE') {
				return { newestGameDate: '2026-12-19', newestFinalDate: '2026-12-18', games: 200, finals: 199 };
			}
			return { newestGameDate: '2026-12-18', newestFinalDate: '2026-12-18', games: 100, finals: 100 };
		},
	};
}

describe('refresh_local gate across modes', () => {
	it('daily mode skips a settled out-of-season league and keeps the due active league', async () => {
		const plan = await planRefresh({
			mode: 'daily', base: 'https://api.test', now: NOW, lookbackDays: 7, ...fakeGate(),
		});
		assert.deepEqual(plan.codes, ['BLEAGUE']);
		assert.equal(plan.since, '2026-12-12');
		assert.equal(plan.errors.length, 0);
	});

	it('weekly mode uses the same active/due selection', async () => {
		const plan = await planRefresh({
			mode: 'weekly', base: 'https://api.test', now: NOW, lookbackDays: 14, ...fakeGate(),
		});
		assert.deepEqual(plan.codes, ['BLEAGUE']);
		assert.equal(plan.since, '2026-12-05');
	});

	it('intraday mode keeps the per-league window from the published catalog', async () => {
		const plan = await planRefresh({
			mode: 'intraday', base: 'https://api.test', now: NOW, ...fakeGate(),
		});
		assert.deepEqual(plan.codes, ['BLEAGUE']);
		assert.equal(plan.since, undefined);
	});

	it('a gate read failure fails that league without hiding other due leagues', async () => {
		const plan = await planRefresh({
			mode: 'daily', base: 'https://api.test', now: NOW, lookbackDays: 7, ...fakeGate({ failCode: 'NBA' }),
		});
		assert.deepEqual(plan.codes, ['BLEAGUE']);
		assert.deepEqual(plan.errors.map((entry) => entry.code), ['NBA']);
		assert.match(plan.errors[0].error, /answered 503/);
	});

	it('fails loudly when no league catalog can be read', async () => {
		const failing = {
			readSlates: async ({ code }) => { throw new Error(`${code} answered 503`); },
			readFreshnessImpl: async () => null,
		};
		await assert.rejects(
			() => planRefresh({ mode: 'daily', base: 'https://api.test', now: NOW, lookbackDays: 7, ...failing }),
			/No league catalog could be read/,
		);
	});

	it('returns no codes when every league is settled or has no due game', async () => {
		const quiet = {
			readSlates: async ({ code }) => (code === 'WNBA'
				? [game({ league: 'WNBA', date: '2026-11-20', scheduledStart: '2026-11-20T23:00:00Z' })]
				: []),
			readFreshnessImpl: async ({ code }) => (code === 'WNBA'
				? { newestGameDate: '2026-11-20', newestFinalDate: '2026-11-20', games: 175, finals: 175 }
				: { newestGameDate: '2026-12-18', newestFinalDate: '2026-12-18', games: 10, finals: 10 }),
		};
		const plan = await planRefresh({ mode: 'daily', base: 'https://api.test', now: NOW, lookbackDays: 7, ...quiet });
		assert.deepEqual(plan.codes, []);
		assert.equal(plan.errors.length, 0);
	});
});
