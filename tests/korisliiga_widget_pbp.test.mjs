import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KorisliigaPbpHarvester, extractKorisliigaPbpStateToken, extractKorisliigaWidgetStateToken } from '../src/scrapers/europe/pbp/KorisliigaPbpHarvester.mjs';
import { extractKorisliigaWidgetStarterContext, transformKorisliigaPbp } from '../src/scrapers/europe/pbp/KorisliigaPbpTransformer.mjs';

const fixtureId = 'fixture-123';
const homeTeamId = 'home-team-123';
const awayTeamId = 'away-team-456';

function providerPbpResponse() {
	const scores = { [homeTeamId]: 2, [awayTeamId]: 0 };
	return {
		data: {
			sub: 'pbp',
			banner: {
				fixture: {
					id: fixtureId,
					competitors: [
						{ entityId: homeTeamId, isHome: true, name: 'Home' },
						{ entityId: awayTeamId, isHome: false, name: 'Away' },
					],
				},
			},
			fixture: { fixtureId },
			periodData: [{
				periodId: 1,
				events: [
					{ eventId: 'jump-1', eventType: 'jumpBall', eventSubType: 'won', entityId: homeTeamId, personId: 'player-home-1', clock: 'PT10M0S', scores: { [homeTeamId]: 0, [awayTeamId]: 0 } },
					{ eventId: 'shot-1', eventType: '2pt', eventSubType: 'layup', entityId: homeTeamId, personId: 'player-home-2', name: 'Shooter', clock: 'PT9M59S', success: true, x: 25.5, y: 49.1, scores },
					{ eventId: 'sub-out-1', eventType: 'substitution', eventSubType: 'out', entityId: homeTeamId, personId: 'player-home-1', clock: 'PT8M0S', scores },
					{ eventId: 'sub-in-1', eventType: 'substitution', eventSubType: 'in', entityId: homeTeamId, personId: 'player-home-3', clock: 'PT8M0S', scores },
				],
			}],
		},
	};
}

test('Korisliiga widget sorts late-logged substitutions before building stints', () => {
	const payload = providerPbpResponse();
	payload.providerResponse = { data: payload.data };
	payload.source = 'sportradar_widget_pbp';
	payload.providerFixtureId = fixtureId;
	payload.gameId = 'F2026_late-sub-order';
	payload.competitionId = 'KORISLIIGA2026';
	payload.providerResponse.data.periodData[0].events = [
		{ eventId: 'start', eventType: 'jumpBall', clock: 'PT10M0S', entityId: homeTeamId, scores: { [homeTeamId]: 0, [awayTeamId]: 0 } },
		{ eventId: 'shot-1', eventType: '2pt', clock: 'PT09M0S', entityId: homeTeamId, personId: 'h0', success: true, scores: { [homeTeamId]: 2, [awayTeamId]: 0 } },
		{ eventId: 'shot-2', eventType: '2pt', clock: 'PT06M0S', entityId: homeTeamId, personId: 'h1', success: true, scores: { [homeTeamId]: 4, [awayTeamId]: 0 } },
		{ eventId: 'shot-3', eventType: '2pt', clock: 'PT04M0S', entityId: homeTeamId, personId: 'h2', success: true, scores: { [homeTeamId]: 6, [awayTeamId]: 0 } },
		// The provider appends this correction after the 04:00 event; it belongs at 08:00.
		{ eventId: 'late-out', eventType: 'substitution', eventSubType: 'out', clock: 'PT08M0S', entityId: homeTeamId, personId: 'h0', scores: { [homeTeamId]: 6, [awayTeamId]: 0 } },
		{ eventId: 'late-in', eventType: 'substitution', eventSubType: 'in', clock: 'PT08M0S', entityId: homeTeamId, personId: 'h5', scores: { [homeTeamId]: 6, [awayTeamId]: 0 } },
	];
	const starterContext = {
		home: Array.from({ length: 5 }, (_, index) => ({ id: `h${index}` })),
		away: Array.from({ length: 5 }, (_, index) => ({ id: `a${index}` })),
	};
	const transformed = transformKorisliigaPbp(payload.gameId, payload, starterContext);
	const stints = transformed.stints;
	assert.deepEqual(stints.map((stint) => [stint.start_clock, stint.end_clock]), [['10:00', '08:00'], ['08:00', '00:00']]);
	assert.equal(stints.reduce((sum, stint) => sum + stint.duration_seconds, 0), 600);
	assert.ok(stints.every((stint) => stint.duration_seconds > 0));
});

test('Korisliiga Sportradar widget PBP source', async (t) => {
	await t.test('extracts only the requested official tab state', () => {
		const token = deflateSync(JSON.stringify({ s: 'site-1', l: 'en-EN', z: 'statistics', f: fixtureId })).toString('base64url');
		assert.equal(extractKorisliigaWidgetStateToken(`&~w=f~${token}`, fixtureId, 'statistics'), token);
		assert.equal(extractKorisliigaWidgetStateToken(`&~w=f~${token}`, fixtureId, 'pbp'), null);
		assert.equal(extractKorisliigaWidgetStateToken(`&~w=f~${token}`, 'other-fixture', 'statistics'), null);
	});

	await t.test('decodes only a PBP tab state for the requested fixture', () => {
		const token = deflateSync(JSON.stringify({ s: 'site-1', l: 'en-EN', z: 'pbp', f: fixtureId })).toString('base64url');
		assert.equal(extractKorisliigaPbpStateToken(`&~w=f~${token}`, fixtureId), token);
		assert.equal(extractKorisliigaPbpStateToken(`&~w=f~${token}`, 'other-fixture'), null);
		const statisticsToken = deflateSync(JSON.stringify({ s: 'site-1', l: 'en-EN', z: 'statistics', f: fixtureId })).toString('base64url');
		assert.equal(extractKorisliigaPbpStateToken(`&~w=f~${statisticsToken}`, fixtureId), null);
	});

	await t.test('fetches widget event data using the official fixture and tab identifiers', async () => {
		const previousFetch = globalThis.fetch;
		const previousNodeEnv = process.env.NODE_ENV;
		const token = deflateSync(JSON.stringify({ s: 'site-1', l: 'en-EN', z: 'pbp', f: fixtureId })).toString('base64url');
		const statisticsToken = deflateSync(JSON.stringify({ s: 'site-1', l: 'en-EN', z: 'statistics', f: fixtureId })).toString('base64url');
		const gameCode = `widget-test-${Date.now()}`;
		const harvester = new KorisliigaPbpHarvester();
		harvester.seasonMap.set('2026', 'season-2026');
		const requested = [];
		const widgetResponse = providerPbpResponse();
		process.env.NODE_ENV = 'development';
		const statisticsResponse = {
			data: {
				sub: 'statistics',
				banner: { fixture: { id: fixtureId } },
				statistics: { data: { base: {
					home: { persons: [{ label: 'Players', rows: [...Array.from({ length: 5 }, (_, index) => ({ starter: true, personId: `h${index}`, personName: `Home ${index}`, entityId: homeTeamId })), { starter: false, personId: 'hb', personName: 'Bench Home', entityId: homeTeamId }] }] },
					away: { persons: [{ label: 'Players', rows: [...Array.from({ length: 5 }, (_, index) => ({ starter: true, personId: `a${index}`, personName: `Away ${index}`, entityId: awayTeamId }))] }] },
				} } },
			},
		};
		globalThis.fetch = async (input) => {
			const url = new URL(String(input));
			requested.push(url);
			if (url.hostname === 'basket.fi' && url.pathname.endsWith(`/games/${gameCode}`)) {
				return new Response(JSON.stringify({
					game_canonical_id: `sr:game:${fixtureId}`,
					team_a_canonical_id: `sr:team:${homeTeamId}:season-2026`,
					team_b_canonical_id: `sr:team:${awayTeamId}:season-2026`,
					team_a_name_en: 'Home', team_b_name_en: 'Away',
					team_a_period_1_score: 2, team_b_period_1_score: 0,
					team_a_period_2_score: 0, team_b_period_2_score: 0,
					team_a_period_3_score: 0, team_b_period_3_score: 0,
					team_a_period_4_score: 0, team_b_period_4_score: 0,
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			if (url.hostname === 'embed-api.eui.connect.sportradar.com' && url.searchParams.get('state') === null) {
				return new Response(JSON.stringify({ data: { tabs: [
					{ sub: 'pbp', link: `&~w=f~${token}` },
					{ sub: 'statistics', link: `&~w=f~${statisticsToken}` },
				] } }), { status: 200 });
			}
			if (url.hostname === 'embed-api.eui.connect.sportradar.com' && url.searchParams.get('state') === token) {
				return new Response(JSON.stringify(widgetResponse), { status: 200 });
			}
			if (url.hostname === 'embed-api.eui.connect.sportradar.com' && url.searchParams.get('state') === statisticsToken) {
				return new Response(JSON.stringify(statisticsResponse), { status: 200 });
			}
			throw new Error(`Unexpected URL ${url}`);
		};
		try {
			const payload = await harvester.fetchKorisliigaPbp(`F2026_${gameCode}`, '2026');
			assert.equal(payload.source, 'sportradar_widget_pbp');
			assert.equal(payload.providerFixtureId, fixtureId);
			assert.deepEqual(requested.map((url) => url.hostname), [
				'basket.fi',
				'embed-api.eui.connect.sportradar.com',
				'embed-api.eui.connect.sportradar.com',
				'embed-api.eui.connect.sportradar.com',
			]);
			assert.ok(requested[1].searchParams.get('fixtureId') === fixtureId);
			assert.ok(requested[2].searchParams.get('fixtureId') === fixtureId);
			assert.equal(requested[3].searchParams.get('fixtureId'), fixtureId);
			assert.equal(payload.providerStatistics.data.sub, 'statistics');
			assert.deepEqual(extractKorisliigaWidgetStarterContext(payload), {
				fixtureId,
				homeTeamId,
				awayTeamId,
				home: Array.from({ length: 5 }, (_, index) => ({ id: `h${index}`, name: `Home ${index}` })),
				away: Array.from({ length: 5 }, (_, index) => ({ id: `a${index}`, name: `Away ${index}` })),
			});
			const invalidRoster = structuredClone(payload);
			invalidRoster.providerStatistics.data.statistics.data.base.home.persons[0].rows[0].starter = false;
			assert.equal(extractKorisliigaWidgetStarterContext(invalidRoster), null, 'an incomplete starter set must fail closed');
			assert.equal(payload.providerResponse.data.periodData[0].events.length, 4);
			const transformed = transformKorisliigaPbp(payload.gameId, payload);
			assert.deepEqual(transformed.events.map((event) => event.event_type), ['JUMPBALL', '2FGM', 'SUB', 'SUB']);
			assert.deepEqual(transformed.events.map((event) => event.clock), ['10:00', '09:59', '08:00', '08:00']);
			assert.equal(transformed.events[1].home_score, 2);
			assert.equal(transformed.events[1].away_score, 0);
			assert.equal(transformed.events[1].player_id, 'player-home-2');
			assert.equal(transformed.events[1].loc_x, 25.5);
			assert.deepEqual(transformed.stints, []);
		} finally {
			globalThis.fetch = previousFetch;
			if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = previousNodeEnv;
			await fs.rm(path.resolve(`data/raw/europe/pbp/korisliiga/2026/F2026_${gameCode}.sportradar_widget.json`), { force: true });
		}
	});

	await t.test('does not accept an empty or wrong-fixture widget PBP response', async () => {
		const previousFetch = globalThis.fetch;
		const previousNodeEnv = process.env.NODE_ENV;
		const gameCode = `widget-empty-${Date.now()}`;
		const token = deflateSync(JSON.stringify({ s: 'site-1', l: 'en-EN', z: 'pbp', f: fixtureId })).toString('base64url');
		const harvester = new KorisliigaPbpHarvester();
		harvester.seasonMap.set('2026', 'season-2026');
		process.env.NODE_ENV = 'development';
		globalThis.fetch = async (input) => {
			const url = new URL(String(input));
			if (url.hostname === 'basket.fi') return new Response(JSON.stringify({
				game_canonical_id: `sr:game:${fixtureId}`,
				team_a_name_en: 'Home', team_b_name_en: 'Away',
				team_a_period_1_score: 2, team_b_period_1_score: 0,
				team_a_period_2_score: 0, team_b_period_2_score: 0,
				team_a_period_3_score: 0, team_b_period_3_score: 0,
				team_a_period_4_score: 0, team_b_period_4_score: 0,
			}), { status: 200 });
			if (url.hostname === 'embed-api.eui.connect.sportradar.com' && !url.searchParams.has('state')) {
				return new Response(JSON.stringify({ data: { tabs: [{ sub: 'pbp', link: `&~w=f~${token}` }] } }), { status: 200 });
			}
			return new Response(JSON.stringify({ data: { sub: 'pbp', banner: { fixture: { id: 'wrong-fixture' } }, periodData: [] } }), { status: 200 });
		};
		try {
			const payload = await harvester.fetchKorisliigaPbp(`F2026_${gameCode}`, '2026');
			assert.equal(payload.source, 'period_scores');
			assert.equal(payload.actions, undefined);
		} finally {
			globalThis.fetch = previousFetch;
			if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = previousNodeEnv;
			await fs.rm(path.resolve(`data/raw/europe/pbp/korisliiga/2026/F2026_${gameCode}.sportradar_widget.json`), { force: true });
		}
	});

	await t.test('keeps a valid period-score fallback when fixture-details request fails', async () => {
		const previousFetch = globalThis.fetch;
		const previousNodeEnv = process.env.NODE_ENV;
		const gameCode = `widget-unavailable-${Date.now()}`;
		const harvester = new KorisliigaPbpHarvester();
		harvester.seasonMap.set('2026', 'season-2026');
		process.env.NODE_ENV = 'development';
		globalThis.fetch = async (input) => {
			const url = new URL(String(input));
			if (url.hostname === 'basket.fi') return new Response(JSON.stringify({
				game_canonical_id: `sr:game:${fixtureId}`,
				team_a_name_en: 'Home', team_b_name_en: 'Away',
				team_a_period_1_score: 2, team_b_period_1_score: 0,
				team_a_period_2_score: 0, team_b_period_2_score: 0,
				team_a_period_3_score: 0, team_b_period_3_score: 0,
				team_a_period_4_score: 0, team_b_period_4_score: 0,
			}), { status: 200 });
			return new Response('unavailable', { status: 503 });
		};
		try {
			const payload = await harvester.fetchKorisliigaPbp(`F2026_${gameCode}`, '2026');
			assert.equal(payload.source, 'period_scores');
			assert.equal(payload.periodScores.length, 4);
		} finally {
			globalThis.fetch = previousFetch;
			if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = previousNodeEnv;
			await fs.rm(path.resolve(`data/raw/europe/pbp/korisliiga/2026/F2026_${gameCode}.sportradar_widget.json`), { force: true });
		}
	});
});
