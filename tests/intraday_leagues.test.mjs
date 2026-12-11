import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
	INTRADAY_LEAGUES,
	gameNeedsRefresh,
	readPublishedSlates,
	selectDueLeagues,
} from '../scripts/intraday_leagues.mjs';

const NOW = new Date('2026-12-11T18:00:00Z');

/**
 * @description Builds one published slate row.
 * @param {Record<string, any>} overrides - Row fields to replace.
 * @returns {Record<string, any>} A `ScheduledGame` row.
 */
function game(overrides = {}) {
	return {
		league: 'BLEAGUE',
		gameId: 'BLEAGUE2026_1',
		date: '2026-12-11',
		scheduledStart: '2026-12-11T09:00:00Z',
		gameState: 'scheduled',
		liveGameState: { state: 'pre', status: 'Scheduled', period: null, clock: null, updatedAt: null },
		...overrides,
	};
}

describe('intraday league gate', () => {
	it('covers every product league, registry order', () => {
		assert.deepEqual([...INTRADAY_LEAGUES], [
			'NBA', 'WNBA', 'EUROLEAGUE', 'EUROCUP', 'BNXT', 'KORISLIIGA', 'BLEAGUE', 'CBA', 'NBL',
		]);
	});

	it('selects a league whose game is live', () => {
		const due = selectDueLeagues([{ code: 'BLEAGUE', games: [game({ gameState: 'live' })] }], { now: NOW });
		assert.deepEqual(due.map((entry) => entry.code), ['BLEAGUE']);
	});

	it('selects a game that is past its tip-off without a result', () => {
		// The daily publish ran before this game finished; the catalog still says scheduled.
		const due = selectDueLeagues(
			[{ code: 'NBL', games: [game({ gameId: 'NBL_1', scheduledStart: '2026-12-11T08:00:00Z' })] }],
			{ now: NOW },
		);
		assert.deepEqual(due.map((entry) => entry.code), ['NBL']);
		assert.match(due[0].reasons[0], /scheduled 2026-12-11T08:00:00Z/);
	});

	it('selects a game inside the lead window and ignores one outside it', () => {
		const near = game({ scheduledStart: '2026-12-11T19:00:00Z' });
		const far = game({ gameId: 'BLEAGUE2026_2', scheduledStart: '2026-12-11T23:30:00Z' });
		assert.equal(gameNeedsRefresh(near, { now: NOW, today: '2026-12-11' }), true);
		assert.equal(gameNeedsRefresh(far, { now: NOW, today: '2026-12-11' }), false);
	});

	it('skips a slate whose games are all final', () => {
		const due = selectDueLeagues(
			[{ code: 'CBA', games: [game({ gameState: 'final' }), game({ gameId: 'x', gameState: 'final' })] }],
			{ now: NOW },
		);
		assert.deepEqual(due, []);
	});

	it('treats postponed and forfeited games as settled', () => {
		for (const gameState of ['postponed', 'forfeit', 'cancelled']) {
			assert.equal(
				gameNeedsRefresh(game({ gameState }), { now: NOW, today: '2026-12-11' }),
				false,
				`${gameState} must not trigger a refresh`,
			);
		}
	});

	it('selects yesterday\'s unresolved game so a missed publish is healed', () => {
		const due = selectDueLeagues(
			[{ code: 'WNBA', games: [game({ date: '2026-12-10', scheduledStart: '2026-12-10T23:00:00Z' })] }],
			{ now: NOW },
		);
		assert.deepEqual(due.map((entry) => entry.code), ['WNBA']);
	});

	it('reads only yesterday, today and tomorrow from the published catalog', async () => {
		const requested = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = new URL(String(input));
			requested.push(url.pathname + url.search);
			assert.equal(new Headers(init?.headers).get('User-Agent'), 'sports-data-intraday/1.0 (+https://github.com/sports-data/probability-engine)');
			if (url.pathname.endsWith('/dates')) {
				return Response.json({ data: ['2026-12-13', '2026-12-12', '2026-12-11', '2026-12-10', '2026-12-09'] });
			}
			return Response.json({ data: [game({ date: url.searchParams.get('date') })] });
		};
		try {
			const games = await readPublishedSlates({ base: 'https://api.test', code: 'NBL', now: NOW });
			assert.deepEqual(requested, [
				'/v1/leagues/NBL/dates',
				'/v1/leagues/NBL/games?date=2026-12-10',
				'/v1/leagues/NBL/games?date=2026-12-11',
				'/v1/leagues/NBL/games?date=2026-12-12',
			]);
			assert.equal(games.length, 3);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('fails loudly when a published read fails instead of reporting nothing to do', async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = async () => Response.json({ error: { code: 'DATABASE_UNAVAILABLE' } }, { status: 503 });
		try {
			await assert.rejects(
				readPublishedSlates({ base: 'https://api.test', code: 'CBA', now: NOW }),
				/answered 503/,
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
