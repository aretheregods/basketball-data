import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyPbpArchive, normalizePbpTeamIdentities } from '../src/stages/2-transform.mjs';
import { transformEuroleaguePbp } from '../src/scrapers/europe/pbp/EuroleaguePbpTransformer.mjs';

const canonical = { homeTeamId: 'canonical-home', awayTeamId: 'canonical-away' };

test('NBL provider team UUIDs normalize using the schedule payload participants', () => {
	const raw = { data: {
		home_team: { id: 'nbl-home', external_id: 'nbl-home', name: 'Home' },
		away_team: { id: 'nbl-away', external_id: 'nbl-away', name: 'Away' },
	} };
	const events = [{ team_id: 'nbl-home' }, { team_id: 'nbl-away' }];
	assert.deepEqual(normalizePbpTeamIdentities('nbl', raw, canonical, events), { unmappedCount: 0 });
	assert.deepEqual(events.map(event => event.team_id), ['canonical-home', 'canonical-away']);
});

test('CBA numeric provider team IDs normalize using source homeTeamId and awayTeamId', () => {
	const events = [{ team_id: '29125' }, { team_id: '29131' }];
	assert.deepEqual(normalizePbpTeamIdentities('cba', { homeTeamId: '29125', awayTeamId: '29131' }, canonical, events), { unmappedCount: 0 });
	assert.deepEqual(events.map(event => event.team_id), ['canonical-home', 'canonical-away']);
});

test('European provider names and codes normalize to canonical schedule participants', () => {
	const raw = { pbp: { TeamA: 'Home Club', CodeTeamA: 'HOM', TeamB: 'Away Club', CodeTeamB: 'AWY' } };
	const events = [{ team_id: 'AWY' }, { team_id: 'Home Club' }];
	assert.deepEqual(normalizePbpTeamIdentities('europe', raw, canonical, events), { unmappedCount: 0 });
	assert.deepEqual(events.map(event => event.team_id), ['canonical-away', 'canonical-home']);
});

test('an unknown non-NBA provider team identity is counted for archive quarantine', () => {
	const events = [{ team_id: 'unexpected-provider-team' }];
	assert.deepEqual(normalizePbpTeamIdentities('cba', {}, canonical, events), { unmappedCount: 1 });
});

test('provider team ID zero is treated as a no-team event marker', () => {
	const events = [{ team_id: 0 }];
	assert.deepEqual(normalizePbpTeamIdentities('wnba', {}, canonical, events), { unmappedCount: 0 });
	assert.equal(events[0].team_id, null);
});

test('PBP archive metadata carries canonical competition identity for European routing', () => {
	const archive = classifyPbpArchive('E2026_test', { source: 'provider' }, 3, '2026-11-26T00:00:00.000Z', 'euroleague');
	assert.equal(archive.competition_id, 'euroleague');
});

test('Korisliiga widget team entity IDs map through fixture home/away flags', () => {
	const raw = {
		source: 'sportradar_widget_pbp',
		providerResponse: {
			data: {
				banner: { fixture: { competitors: [
					{ entityId: 'widget-home', isHome: true },
					{ entityId: 'widget-away', isHome: false },
				] } },
			periodData: [],
			},
		},
	};
	const events = [{ team_id: 'widget-home' }, { team_id: 'widget-away' }];
	assert.deepEqual(normalizePbpTeamIdentities('europe', raw, { homeTeamId: 'ktp-basket', awayTeamId: 'bisons-loimaa' }, events), { unmappedCount: 0 });
	assert.deepEqual(events, [{ team_id: 'ktp-basket' }, { team_id: 'bisons-loimaa' }]);
});

test('EuroLeague events and stint sides use canonical home and away identities', () => {
	const raw = { seasonCode: 'E2026', pbp: { TeamA: 'Home Club', CodeTeamA: 'HOM', TeamB: 'Away Club', CodeTeamB: 'AWY', Rows: [
		{ PERIOD: 1, MARKERTIME: '09:00', TEAM: 'Away Club', CODETEAM: 'AWY', PLAYTYPE: '2FGM', POINTS_A: 0, POINTS_B: 2, PLAYER_ID: 'away-player' },
		{ PERIOD: 1, MARKERTIME: '08:00', TEAM: 'Home Club', CODETEAM: 'HOM', PLAYTYPE: '2FGM', POINTS_A: 2, POINTS_B: 2, PLAYER_ID: 'home-player' },
	] } };
	const { events, stints } = transformEuroleaguePbp('E2026_test', raw, canonical);
	assert.deepEqual(events.map(event => event.team_id), ['canonical-away', 'canonical-home']);
	// The payload states no starting five (no box score and no substitution
	// events), so its stints are withheld rather than guessed, and the events keep
	// their canonical sides.
	assert.deepEqual(stints, []);
	assert.equal(events.length, 2);
	assert.ok(events.every(event => String(event.event_id).includes('_pbp_')));
});
