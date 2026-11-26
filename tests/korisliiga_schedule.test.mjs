import test from 'node:test';
import assert from 'node:assert/strict';
import { KorisliigaHarvester } from '../src/scrapers/europe/harvesters/KorisliigaHarvester.mjs';
import { EuropeScraper } from '../src/scrapers/europe/europe.mjs';

test('Korisliiga harvester captures the complete schedule while returning box-score slugs only for confirmed games', async () => {
	const originalFetch = globalThis.fetch;
	const requests = [];
	globalThis.fetch = async (input) => {
		const url = String(input);
		requests.push(url);
		if (url.endsWith('/seasons')) {
			return new Response(JSON.stringify({ seasons: [{ season_start_year: '2026', season_public_id: 'season-2026', season_name: '2026-2027' }] }));
		}
		if (url.endsWith('/teams')) {
			return new Response(JSON.stringify({ teams: [{ public_id: 'team-a', name_en: 'Home Club', code3_en: 'HOM' }] }));
		}
		return new Response(JSON.stringify({
			count: 2,
			games: [
				{
					game_public_id: 'confirmed-id', status: 'CONFIRMED', score_a: 81, score_b: 74,
					team_a_name_en: 'Home Club', team_b_name_en: 'Away Club', time: '2026-10-01T16:00:00Z',
				},
				{
					game_public_id: 'scheduled-id', status: 'SCHEDULED', score_a: null, score_b: null,
					team_a_name_en: 'Club A', team_b_name_en: 'Club B', time: '2026-12-01T16:00:00Z',
				},
			],
		}));
	};
	try {
		const harvester = new KorisliigaHarvester();
		const slugs = await harvester.getSeasonGameSlugs('2026');
		assert.equal(slugs.length, 1);
		assert.match(slugs[0], /F2026_confirmed-id$/);
		assert.deepEqual(requests.map(url => url.endsWith('/seasons')), [true, false, false]);
		assert.equal(harvester.scheduleSnapshot.competitionId, 'korisliiga');
		assert.equal(harvester.scheduleSnapshot.seasonCode, 'F2026');
		assert.equal(harvester.scheduleSnapshot.complete, true);
		assert.equal(harvester.scheduleSnapshot.total, 2);
		assert.equal(harvester.scheduleSnapshot.games.length, 2);
		assert.equal(harvester.scheduleSnapshot.teams[0].code3_en, 'HOM');
		assert.ok(harvester.scheduleSnapshot.retrievedAt);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('EuropeScraper exposes the Korisliiga snapshot captured by its league harvester', async () => {
	const scraper = new EuropeScraper({ competitions: 'korisliiga' });
	const snapshot = { complete: true, competitionId: 'korisliiga', season: '2026', games: [{ game_public_id: 'id' }] };
	scraper.engines.korisliiga.getSeasonGameSlugs = async () => {
		scraper.engines.korisliiga.harvester.scheduleSnapshot = snapshot;
		return ['club-a-vs-club-b-F2026_id'];
	};
	await scraper.getSeasonGameSlugs('2026');
	assert.equal(scraper.schedule, snapshot);
	assert.deepEqual(scraper.schedules, [snapshot]);
});
