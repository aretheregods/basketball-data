import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fetchBnxtFibaLiveStats, mapBnxtFibaBoxScore } from './BnxtFibaLiveStats.mjs';
import { BnxtScraper } from '../BnxtScraper.mjs';
import { BnxtPbpHarvester } from '../pbp/BnxtPbpHarvester.mjs';
import { BnxtHarvester } from './BnxtHarvester.mjs';
import { fetchBnxtLeagueSchedule, mapBnxtLeagueScheduleGame } from './BnxtLeaguePbp.mjs';
import { mapBnxtSportpressGame } from './BnxtSchedule.mjs';
import { EuropeScraper } from '../europe.mjs';

/**
 * @description Builds a minimal successful fetch response.
 * @param {Object} payload - JSON body.
 * @returns {{ok: boolean, status: number, json: () => Promise<Object>}} Response stub.
 */
function ok(payload) {
	return { ok: true, status: 200, json: async () => payload };
}

test('BNXT League schedule reads every published phase and deduplicates fixtures', async () => {
	const requests = [];
	const fetchImpl = async (url) => {
		const requested = String(url);
		requests.push(requested);
		if (requested.includes('/phase/season/2027')) {
			return ok({ data: [{ competition: { id: 25 }, phases: [{ id: 183 }] }] });
		}
		if (requested.includes('/schedule/club/2027')) {
			return ok({ data: [
				{
					id: 11393, game_time: '2026-11-21 20:30:00', status: 'finished',
					competition: { id: 25 }, phase: { id: 183 },
					competitors: [
						{ side: 1, finalScore: 73, competition_team: { id: 28, name: 'CityX Mons' }, period_scores: [{ period_id: 1, score: 20 }] },
						{ side: 2, finalScore: 82, competition_team: { id: 8, name: 'AB InBev Leuven Bears' }, period_scores: [{ period_id: 1, score: 18 }] },
					],
				},
				{
					id: 11397, game_time: '2026-12-04 20:00:00', status: 'ready',
					competition: { id: 25 }, phase: { id: 183 },
					competitors: [
						{ side: 1, finalScore: 0, competition_team: { id: 7, name: 'House of Talents Spurs Kortrijk' } },
						{ side: 2, finalScore: 0, competition_team: { id: 2, name: 'Val-Dieu Spirou Basket' } },
					],
				},
			] });
		}
		throw new Error(`Unexpected URL ${requested}`);
	};

	const fixtures = await fetchBnxtLeagueSchedule('2027', fetchImpl);
	assert.equal(fixtures.length, 2);
	assert.ok(requests.some((url) => url.includes('/phase/season/2027')));
	assert.ok(requests.some((url) => url.includes('phase_id=183')));
	assert.deepEqual(mapBnxtLeagueScheduleGame({
		id: 11393, game_time: '2026-11-21 20:30:00', status: 'finished',
		competition: { id: 25 }, phase: { id: 183 },
		competitors: [
			{ side: 1, finalScore: 73, competition_team: { id: 28, name: 'CityX Mons' }, period_scores: [{ period_id: 1, score: 20 }] },
			{ side: 2, finalScore: 82, competition_team: { id: 8, name: 'AB InBev Leuven Bears' }, period_scores: [{ period_id: 1, score: 18 }] },
		],
	}, '2027'), {
		date: '2026-11-21',
		time: '20:30',
		home_team: 'CityX Mons',
		away_team: 'AB InBev Leuven Bears',
		home_team_id: 28,
		away_team_id: 8,
		external_id: '11393',
		genius_id: null,
		status: 'finished',
		home_score: 73,
		away_score: 82,
		competition_id: 25,
		phase_id: 183,
		season_end_year: '2027',
		game_time: '2026-11-21 20:30:00',
		competitors: [
			{ side: 1, finalScore: 73, competition_team: { id: 28, name: 'CityX Mons' }, period_scores: [{ period_id: 1, score: 20 }] },
			{ side: 2, finalScore: 82, competition_team: { id: 8, name: 'AB InBev Leuven Bears' }, period_scores: [{ period_id: 1, score: 18 }] },
		],
	});
});

test('Sportpress schedule mapping preserves finished status and official score orientation', () => {
	const fixture = mapBnxtSportpressGame({
		id: 10569,
		game_time: '2026-04-28 20:00:00',
		status: 'finished',
		competitors: [
			{ side: 2, finalScore: 65, competition_team: { id: 502, name: 'Away Club', short_name: 'AWY' } },
			{ side: 1, finalScore: 99, competition_team: { id: 506, name: 'Home Club', short_name: 'HOM' } },
		],
	}, '2026');
	assert.equal(fixture.identifier, 'N2026_10569');
	assert.equal(fixture.status, 'completed');
	assert.equal(fixture.provider_status, 'finished');
	assert.equal(fixture.home_team_id, 506);
	assert.equal(fixture.away_team_id, 502);
	assert.equal(fixture.home_score, 99);
	assert.equal(fixture.away_score, 65);
	assert.equal(fixture.localDate, '2026-04-28');
});

test('BnxtHarvester reads the league site schedule without a third-party portal', async () => {
	const originalNodeEnv = process.env.NODE_ENV;
	const originalFetch = globalThis.fetch;
	const metadata = new Map();
	const requestedUrls = [];
	const fixture = (id, home, away, scores, status) => ({
		id,
		game_time: `2027-05-0${id % 10} 20:30:00`,
		status,
		competition: { id: 25 },
		phase: { id: 183 },
		competitors: [
			{ side: 1, finalScore: scores[0], competition_team: { id: 10, name: home, short_name: 'HOM' } },
			{ side: 2, finalScore: scores[1], competition_team: { id: 11, name: away, short_name: 'AWY' } },
		],
	});
	try {
		process.env.NODE_ENV = 'development';
		globalThis.fetch = async (url) => {
			const requested = String(url);
			requestedUrls.push(requested);
			if (requested.includes('/phase/season/2027')) {
				return ok({ data: [{ competition: { id: 25 }, phases: [{ id: 183 }] }] });
			}
			if (requested.includes('/schedule/club/2027')) {
				return ok({ data: [
					fixture(11271, 'House of Talents Spurs Kortrijk', 'Donar Groningen', [82, 76], 'finished'),
				] });
			}
			throw new Error(`Unexpected URL ${requested}`);
		};
		const harvester = new BnxtHarvester({ setGameMetadata: (id, value) => metadata.set(id, value) });
		const slugs = await harvester.getSeasonGameSlugs('2027');
		assert.equal(slugs.length, 1);
		assert.equal(metadata.get('11271').gameData.competitors[0].finalScore, 82);
		assert.equal(harvester.scheduleSnapshot.games.length, 1);
		assert.equal(harvester.scheduleSnapshot.games[0].identifier, 'N2027_11271');
		assert.equal(harvester.scheduleSnapshot.games[0].status, 'completed');
		assert.equal(harvester.scheduleSnapshot.games[0].provider_status, 'finished');
		assert.equal(harvester.scheduleSnapshot.games[0].home_score, 82);
		assert.equal(harvester.scheduleSnapshot.games[0].away_score, 76);
		assert.ok(requestedUrls.every((url) => !url.includes('bnxtportal.com')));
	} finally {
		globalThis.fetch = originalFetch;
		if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = originalNodeEnv;
	}
});

test('BnxtHarvester recovers the season from the per-team statistics endpoint when the schedule is unavailable', async () => {
	const originalNodeEnv = process.env.NODE_ENV;
	const originalFetch = globalThis.fetch;
	const metadata = new Map();
	try {
		process.env.NODE_ENV = 'development';
		globalThis.fetch = async (url) => {
			const requestUrl = String(url);
			if (requestUrl.includes('/phase/season/')) {
				return { ok: true, json: async () => ({ data: [{ competition: { id: 25 }, phases: [{ id: 183 }] }] }) };
			}
			if (requestUrl.includes('/schedule/club/')) {
				return { ok: false, status: 503, statusText: 'Unavailable' };
			}
			if (requestUrl.includes('/competition-team/all')) {
				return { ok: true, json: async () => ({ data: [{ id: 1 }] }) };
			}
			if (requestUrl.includes('/statistics-by-game/total/')) {
				return { ok: true, json: async () => ({ data: [{
					id: 11271,
					game_time: '2026-10-02 20:30:00',
					status: 'finished',
					competitors: [
						{ side: 1, finalScore: 82, competition_team: { id: 10, name: 'House of Talents Spurs Kortrijk', short_name: 'KOR' } },
						{ side: 2, finalScore: 76, competition_team: { id: 11, name: 'Donar Groningen', short_name: 'DON' } }
					]
				}] }) };
			}
			throw new Error(`Unexpected URL ${requestUrl}`);
		};
		const harvester = new BnxtHarvester({ setGameMetadata: (id, value) => metadata.set(id, value) });
		const slugs = await harvester.getSeasonGameSlugs('2027');
		assert.equal(slugs.length, 1);
		assert.equal(harvester.scheduleSnapshot.games[0].identifier, 'N2027_11271');
		assert.equal(harvester.scheduleSnapshot.games[0].status, 'completed');
		assert.equal(harvester.scheduleSnapshot.games[0].home_score, 82);
		assert.equal(harvester.scheduleSnapshot.games[0].away_score, 76);
		assert.equal(metadata.get('11271').gameData.competitors[0].finalScore, 82);
	} finally {
		globalThis.fetch = originalFetch;
		if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = originalNodeEnv;
	}
});

test('EuropeScraper forwards harvested Genius IDs to BNXT PBP fetching', async () => {
	const scraper = new EuropeScraper({ competitions: 'bnxt' });
	scraper.engines.bnxt.setGameMetadata('11271', { geniusMatchId: 2873603, gameData: {} });
	let receivedArgs;
	scraper.bnxtPbpHarvester.fetchBnxtPbp = async (...args) => {
		receivedArgs = args;
		return { source: 'test' };
	};

	const payload = await scraper.fetchPbp('N2027_11271', '2027');
	assert.deepEqual(receivedArgs, ['N2027_11271', '2027', 2873603]);
	assert.equal(payload.source, 'test');
});

test('fetchBnxtFibaLiveStats accepts a FIBA game payload and rejects HTTP errors', async () => {
	const feed = { tm: { '1': {}, '2': {} }, pbp: [] };
	const fetchImpl = async (url) => {
		assert.equal(url, 'https://fibalivestats.dcd.shared.geniussports.com/data/2143742/data.json');
		return { ok: true, json: async () => feed };
	};
	assert.equal(await fetchBnxtFibaLiveStats('2143742', fetchImpl), feed);
	await assert.rejects(
		fetchBnxtFibaLiveStats('2143742', async () => ({ ok: false, status: 404 })),
		/HTTP 404/
	);
});

test('mapBnxtFibaBoxScore maps team totals, players, and advanced stats', () => {
	const mapped = mapBnxtFibaBoxScore({
		period: 4,
		periodLength: 10,
		tm: {
			'1': {
				name: 'Home Club', code: 'HOM', score: 83,
				tot_sPoints: 83, tot_sFieldGoalsMade: 30, tot_sPointsSecondChance: 12,
				pl: { '7': {
					firstName: 'Alex', familyName: 'Player', shirtNumber: '7', sMinutes: '22:10',
					sPoints: 14, sFieldGoalsMade: 5, sFieldGoalsAttempted: 11,
					sReboundsTotal: 6, sPlusMinusPoints: 4, sPointsInThePaint: 8, eff_1: 15
				} }
			},
			'2': { name: 'Away Club', code: 'AWY', score: 79, pl: {} }
		}
	}, {
		gameId: 'home-vs-away-N2026_7161', competitionId: 'bnxt', seasonYear: '2026', matchId: '2143742'
	});

	assert.equal(mapped.source, 'fiba_livestats');
	assert.equal(mapped.homeTeam.score, 83);
	assert.equal(mapped.homeTeam.statistics.fgm, 30);
	assert.equal(mapped.homeTeam.advancedStats.pointsSecondChance, 12);
	assert.equal(mapped.homeTeam.players[0].playerName, 'Alex Player');
	assert.equal(mapped.homeTeam.players[0].statistics.min, '22:10');
	assert.equal(mapped.homeTeam.players[0].advancedStats.efficiency, 15);
	assert.equal(mapped.awayTeam.teamId, 'AWY');
	assert.equal(mapBnxtFibaBoxScore({ tm: { '1': {} } }, {
		gameId: 'g', competitionId: 'bnxt', seasonYear: '2026', matchId: '1'
	}), null);
});

test('BnxtScraper falls back to FIBA LiveStats after BNXT API errors', async () => {
	const originalCwd = process.cwd();
	const originalNodeEnv = process.env.NODE_ENV;
	const originalFetch = globalThis.fetch;
	const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'bnxt-fiba-fallback-'));
	const requestedUrls = [];
	const fibaData = {
		tm: {
			'1': { name: 'Home', code: 'HOM', score: 81, pl: {} },
			'2': { name: 'Away', code: 'AWY', score: 76, pl: {} }
		},
		pbp: []
	};

	try {
		process.chdir(tempDirectory);
		process.env.NODE_ENV = 'development';
		globalThis.fetch = async (url) => {
			requestedUrls.push(String(url));
			if (String(url).includes('/data/2143742/data.json')) {
				return { ok: true, json: async () => fibaData };
			}
			return { ok: false, status: 401, statusText: 'Unauthorized' };
		};

		const scraper = new BnxtScraper();
		scraper.setGameMetadata('7161', { geniusMatchId: '2143742' });
		const boxScore = await scraper.getUnifiedBoxScore('home-vs-away-N2026_7161');

		assert.equal(boxScore.source, 'fiba_livestats');
		assert.equal(boxScore.homeTeam.score, 81);
		assert.equal(boxScore.awayTeam.score, 76);
		assert.ok(requestedUrls.some(url => url.includes('/data/2143742/data.json')));
	} finally {
		globalThis.fetch = originalFetch;
		if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = originalNodeEnv;
		process.chdir(originalCwd);
		await fs.rm(tempDirectory, { recursive: true, force: true });
	}
});

test('BnxtPbpHarvester uses an available Genius ID when BNXT metadata lookup fails', async () => {
	const originalCwd = process.cwd();
	const originalNodeEnv = process.env.NODE_ENV;
	const originalFetch = globalThis.fetch;
	const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'bnxt-fiba-pbp-'));
	const requestedUrls = [];
	const fibaData = {
		tm: { '1': { name: 'Home' }, '2': { name: 'Away' } },
		pbp: [{ actionNumber: 1, period: 1, gt: '00:09:45', tno: 1, actionType: '3pt', success: 1 }]
	};

	try {
		process.chdir(tempDirectory);
		process.env.NODE_ENV = 'development';
		globalThis.fetch = async (url) => {
			requestedUrls.push(String(url));
			if (String(url).includes('/data/2143742/data.json')) {
				return { ok: true, json: async () => fibaData };
			}
			return { ok: false, status: 401, statusText: 'Unauthorized' };
		};

		const harvester = new BnxtPbpHarvester({ bypassNetwork: false });
		const payload = await harvester.fetchBnxtPbp('home-vs-away-N2026_7161', '2026', '2143742');
		assert.equal(payload.source, 'fiba_livestats');
		assert.equal(payload.geniusId, '2143742');
		assert.equal(payload.data.pbp.length, 1);
		assert.ok(requestedUrls.some(url => url.includes('/data/2143742/data.json')));
	} finally {
		globalThis.fetch = originalFetch;
		if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = originalNodeEnv;
		process.chdir(originalCwd);
		await fs.rm(tempDirectory, { recursive: true, force: true });
	}
});
