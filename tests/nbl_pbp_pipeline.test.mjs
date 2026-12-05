import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { NblScraper } from '../src/scrapers/nbl/NblScraper.mjs';
import { NblPbpHarvester } from '../src/scrapers/nbl/harvesters/NblPbpHarvester.mjs';
import { extractStage } from '../src/stages/1-extract.mjs';
import { transformStage } from '../src/stages/2-transform.mjs';
import { loadStage, initDatabase } from '../src/stages/3-load.mjs';
import { transformNblPbp, parseFibaClockToSeconds, calculateGameSecondsRemaining, normalizeNblAction, sortActionsChronologically, dedupeNblActions } from '../src/scrapers/nbl/pbp/NblPbpTransformer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const mockFibaPbpResponse = {
	pbp: [
		{
			actionNumber: 1,
			period: 1,
			gt: "10:00",
			actionType: "period",
			subType: "start",
			text: "Start of 1st Quarter",
			s1: 0,
			s2: 0
		},
		{
			actionNumber: 2,
			period: 1,
			gt: "09:30",
			actionType: "shot",
			subType: "3pt",
			scoring: 1,
			success: 1,
			tno: "MELB",
			personId: "chris-goulding",
			text: "Chris Goulding 3pt Shot Made",
			s1: 3,
			s2: 0,
			x: 12.5,
			y: 25.0,
			distance: 7.25
		},
		{
			actionNumber: 3,
			period: 1,
			gt: "08:45",
			actionType: "substitution",
			tno: "MELB",
			personId: "chris-goulding",
			subPersonId: "shea-ili",
			text: "Substitution: Shea Ili in for Chris Goulding",
			s1: 3,
			s2: 0
		},
		{
			actionNumber: 4,
			period: 1,
			gt: "00:00",
			actionType: "period",
			subType: "end",
			text: "End of 1st Quarter",
			s1: 3,
			s2: 0
		}
	]
};

const mockTier1ApiPayload = {
	source: 'nbl_api',
	data: {
		actions: [
			{
				actionId: 101,
				period: 1,
				clock: "09:50",
				type: "3pt jump shot made",
				teamId: "MELB",
				playerId: "chris-goulding",
				description: "Chris Goulding 3pt jump shot made",
				scoreHome: 3,
				scoreAway: 0
			},
			{
				actionId: 102,
				period: 1,
				clock: "09:20",
				type: "substitution",
				teamId: "MELB",
				playerId: "chris-goulding",
				secondaryPlayerId: "shea-ili",
				description: "Substitution: Shea Ili in for Chris Goulding",
				scoreHome: 3,
				scoreAway: 0
			}
		]
	}
};

const mockTier2WebflowPayload = {
	source: 'webflow_state',
	data: {
		pbp: [
			{
				eventNum: 1,
				quarter: 1,
				time: "08:10",
				eventType: "2pt made",
				team: "SYDN",
				playerId: "jaylen-adams",
				desc: "Jaylen Adams 2pt layup made",
				score: "3 - 2"
			}
		]
	}
};

test.before(async () => {
	process.env.NODE_ENV = 'test';
	for (const key of Object.keys(process.env)) {
		if (key.startsWith('NODE_TEST_') || key === 'NODE_CHANNEL_FD') {
			delete process.env[key];
		}
	}
	await fs.rm(path.resolve(`data/raw/nbl_pbp_test`), { recursive: true, force: true });
	await fs.rm(path.resolve(`data/transformed/nbl_pbp_test`), { recursive: true, force: true });
	await fs.rm(path.resolve(`data/SQL/NBL_PBP_TEST.sqlite`), { force: true });
});

test.after(async () => {
	await fs.rm(path.resolve(`data/raw/nbl_pbp_test`), { recursive: true, force: true });
	await fs.rm(path.resolve(`data/transformed/nbl_pbp_test`), { recursive: true, force: true });
	await fs.rm(path.resolve(`data/SQL/NBL_PBP_TEST.sqlite`), { force: true });
});

test.describe('NBL Play-by-Play Unit Tests', () => {
	test('NblPbpHarvester should resolve Rosetta UUID to numeric FIBA media ID', async () => {
		const harvester = new NblPbpHarvester({ bypassNetwork: false });
		const uuid = '00000000-0000-4000-8000-000000002099';
		harvester.seasonMatchCache['2099'] = [{ id: uuid, external_media_id: '72016892', match_status: 'scheduled', start_time_datetime: new Date(Date.now() - 86400000).toISOString() }];
		const cachePath = path.resolve(`data/raw/nbl/pbp/2099/O2099_${uuid}.json`);
		await fs.rm(cachePath, { force: true });
		const originalFetch = globalThis.fetch;
		const requestedUrls = [];
		globalThis.fetch = async url => {
			requestedUrls.push(String(url));
			if (String(url).includes(`/get/match/${uuid}/live/all`)) {
				return { ok: true, status: 200, json: async () => ({ data: { external_media_id: '72016892', play_by_play: [] } }) };
			}
			if (String(url).includes('/data/72016892/data.json')) {
				return { ok: true, status: 200, json: async () => ({ pbp: [{ actionNumber: 1 }] }) };
			}
			throw new Error(`Unexpected request URL: ${url}`);
		};
		try {
			const payload = await harvester.fetchNblPbp(`O2099_${uuid}`, '2099');
			assert.equal(payload.source, 'fiba_livestats');
			assert.deepEqual(requestedUrls, [
				`https://prod.rosetta.nbl.com.au/get/match/${uuid}/live/all`,
				'https://fibalivestats.dcd.shared.geniussports.com/data/72016892/data.json'
			]);
		} finally {
			globalThis.fetch = originalFetch;
			await fs.rm(cachePath, { force: true });
		}
	});

	test('parseFibaClockToSeconds should accurately parse FIBA clock strings and ISO durations', () => {
		assert.equal(parseFibaClockToSeconds('10:00', 1), 600);
		assert.equal(parseFibaClockToSeconds('08:45.5', 1), 525.5);
		assert.equal(parseFibaClockToSeconds('PT08M45.00S', 1), 525);
		assert.equal(parseFibaClockToSeconds('00:00', 1), 0);
	});

	test('calculateGameSecondsRemaining should properly compute FIBA 10-min quarter and OT clocks', () => {
		assert.equal(calculateGameSecondsRemaining(1, 600), 2400); // Q1 10:00 = 1800 + 600
		assert.equal(calculateGameSecondsRemaining(4, 0), 0);     // Q4 00:00 = 0
		assert.equal(calculateGameSecondsRemaining(5, 300), 300); // OT1 05:00 = 300
	});

	test('normalizeNblAction should map action descriptions to standard event types', () => {
		assert.equal(normalizeNblAction('Chris Goulding 3pt jump shot made', '3pt'), '3FGM');
		assert.equal(normalizeNblAction('Substitution: Shea Ili in for Chris Goulding', 'sub'), 'SUB');
		assert.equal(normalizeNblAction('Jaylen Adams offensive rebound', 'reb'), 'ORB');
	});

	test('transformNblPbp should clean raw FIBA LiveStats PBP JSON and generate derived 5-on-5 stints', () => {
		const result = transformNblPbp('melbourne-united-vs-sydney-kings-O2024_10001', mockFibaPbpResponse);

		assert.equal(result.events.length, 4);
		assert.equal(result.events[1].event_type, '3FGM');
		assert.equal(result.events[1].home_score, 3);
		assert.equal(result.events[1].loc_x, 12.5);
		assert.equal(result.events[1].loc_y, 25.0);
		assert.equal(result.events[1].game_seconds_remaining, 2370); // 1800 + 570

		assert.equal(result.stints.length, 2);
		assert.equal(result.stints[0].game_id, 'melbourne-united-vs-sydney-kings-O2024_10001');
		assert.equal(result.stints[0].period, 1);
		assert.equal(result.stints[0].duration_seconds, 75);
		// FIBA substitution semantics: `personId` leaves and `subPersonId` enters.
		assert.deepEqual(JSON.parse(result.stints[0].home_lineup_hash), ['chris-goulding']);
		assert.deepEqual(JSON.parse(result.stints[1].home_lineup_hash), ['shea-ili']);
	});

	test('transformNblPbp should extract Rosetta object IDs, resolve and-one scorers, and build lineups from payload teams', () => {
		const rosettaPayload = {
			source: 'rosetta_live',
			data: {
				home_team: { id: 'team-home', external_id: 'team-home', name: 'Home Team' },
				away_team: { id: 'team-away', external_id: 'team-away', name: 'Away Team' },
				play_by_play: [
					{ action_id: 1, period: 1, clock: '10:00', action_type: 'period', sub_type: 'Start', score_1: 0, score_2: 0 },
					{ action_id: 2, period: 1, clock: '09:30', action_type: '2pt', sub_type: 'Layup', success: true, team: { id: 'team-home', external_id: 'team-home' }, player: { id: 'pl-home', external_id: 'pl-home', full_name: 'Home Star' }, score_1: 2, score_2: 0 },
					{ action_id: 3, period: 1, clock: '09:30', action_type: 'substitution', sub_type: 'In', team: { id: 'team-home', external_id: 'team-home' }, player: { id: 'pl-bench', external_id: 'pl-bench', full_name: 'Bench Man' }, score_1: 2, score_2: 0 },
					{ action_id: 4, period: 1, clock: '09:30', action_type: 'substitution', sub_type: 'Out', team: { id: 'team-home', external_id: 'team-home' }, player: { id: 'pl-home', external_id: 'pl-home', full_name: 'Home Star' }, score_1: 2, score_2: 0 },
					// Feed scores the basket but records no player on the make...
					{ action_id: 5, period: 1, clock: '05:00', action_type: '2pt', sub_type: 'Layup', success: true, team: { id: 'team-away', external_id: 'team-away' }, player: null, score_1: 2, score_2: 2 },
					// ...the and-one free throw identifies the scorer.
					{ action_id: 6, period: 1, clock: '05:00', action_type: 'freeThrow', sub_type: '1Of1', success: true, team: { id: 'team-away', external_id: 'team-away' }, player: { id: 'pl-aw', external_id: 'pl-aw', full_name: 'Away Star' }, score_1: 2, score_2: 3 },
					{ action_id: 7, period: 1, clock: '00:00', action_type: 'period', sub_type: 'End', score_1: 2, score_2: 3 }
				]
			}
		};
		const result = transformNblPbp('O2026_rosetta-game', rosettaPayload, 'NBL2026');

		assert.equal(result.events.length, 7);
		// Object-valued team/player entities must resolve to scalar IDs, never "[object Object]".
		for (const event of result.events) {
			assert.notEqual(event.player_id, '[object Object]');
			assert.notEqual(event.team_id, '[object Object]');
		}
		const scoringMake = result.events.find(event => event.event_id === 'O2026_rosetta-game_pbp_5_4');
		assert.equal(scoringMake.player_id, 'pl-aw', 'unattributed make recovers the and-one shooter');
		assert.equal(scoringMake.team_id, 'team-away');
		const attributedMake = result.events.find(event => event.event_id === 'O2026_rosetta-game_pbp_2_1');
		assert.equal(attributedMake.player_id, 'pl-home');
		assert.equal(attributedMake.team_id, 'team-home');

		// Same-clock substitutions are applied as one batch, so there is no transient
		// 6-player lineup between the "In" and its paired "Out".
		assert.equal(result.stints.length, 2);
		assert.deepEqual(JSON.parse(result.stints[0].home_lineup_hash), ['pl-home'], 'first stint holds the initial lineup');
		assert.deepEqual(JSON.parse(result.stints[1].home_lineup_hash), ['pl-bench'], 'batched In/Out leaves only the entering player');
		assert.deepEqual(JSON.parse(result.stints[1].away_lineup_hash), ['pl-aw'], 'away lineup routed from the payload away team');
	});

	test('transformNblPbp should seed lineups from the declared starting five', () => {
		const payload = {
			source: 'rosetta_live',
			data: {
				home_team: { id: 'home', external_id: 'home' },
				away_team: { id: 'away', external_id: 'away' },
				player_match_statistics: [
					{ period: '0', starter: true, player: { external_id: 'h1' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'h2' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'h3' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'h4' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'h5' }, team: { external_id: 'home' } },
					{ period: '0', starter: false, player: { external_id: 'hbench' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'a1' }, team: { external_id: 'away' } },
					{ period: '0', starter: true, player: { external_id: 'a2' }, team: { external_id: 'away' } },
					{ period: '0', starter: true, player: { external_id: 'a3' }, team: { external_id: 'away' } },
					{ period: '0', starter: true, player: { external_id: 'a4' }, team: { external_id: 'away' } },
					{ period: '0', starter: true, player: { external_id: 'a5' }, team: { external_id: 'away' } }
				],
				play_by_play: [
					{ action_id: 1, period: 1, clock: '10:00', action_type: 'period', sub_type: 'Start' },
					// A bench player scores first and would otherwise be inferred as a starter.
					{ action_id: 2, period: 1, clock: '09:50', action_type: '2pt', success: true, team: 'home', player: 'hbench' },
					// The real starter h1 is subbed out; with starter seeding this is a real swap.
					{ action_id: 3, period: 1, clock: '09:30', action_type: 'substitution', sub_type: 'Out', team: 'home', player: 'h1' },
					{ action_id: 4, period: 1, clock: '09:30', action_type: 'substitution', sub_type: 'In', team: 'home', player: 'h6' },
					{ action_id: 5, period: 1, clock: '00:00', action_type: 'period', sub_type: 'End' }
				]
			}
		};
		const result = transformNblPbp('O2026_starters', payload, 'NBL2026');
		const first = JSON.parse(result.stints[0].home_lineup_hash);
		assert.deepEqual(first, ['h1', 'h2', 'h3', 'h4', 'h5'], 'first stint uses the declared starters, not early scorers');
		for (const stint of result.stints) {
			assert.ok(JSON.parse(stint.home_lineup_hash).length <= 5, 'home lineup never exceeds five');
			assert.ok(JSON.parse(stint.away_lineup_hash).length <= 5, 'away lineup never exceeds five');
		}
	});

	test('transformNblPbp must not seat a fixture marker in the lineup', () => {
		// Rosetta opens and closes every match with a `fixture` marker whose `player`
		// field carries a constant system identifier and no team. That identifier is
		// not a player; seating it in the home five made every lineup fail roster
		// identity, which excluded 47 games of the 2022 season and 20 of 2024.
		const payload = {
			source: 'rosetta_live',
			data: {
				home_team: { id: 'home', external_id: 'home' },
				away_team: { id: 'away', external_id: 'away' },
				player_match_statistics: [
					{ period: '0', starter: true, player: { external_id: 'h1' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'h2' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'h3' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'h4' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'h5' }, team: { external_id: 'home' } },
					{ period: '0', starter: true, player: { external_id: 'a1' }, team: { external_id: 'away' } },
					{ period: '0', starter: true, player: { external_id: 'a2' }, team: { external_id: 'away' } },
					{ period: '0', starter: true, player: { external_id: 'a3' }, team: { external_id: 'away' } },
					{ period: '0', starter: true, player: { external_id: 'a4' }, team: { external_id: 'away' } },
					{ period: '0', starter: true, player: { external_id: 'a5' }, team: { external_id: 'away' } }
				],
				play_by_play: [
					{ action_id: 1, period: 1, clock: '10:00', action_type: 'fixture', system_action_type: 'game', sub_type: 'Start', player: 'system-id', team: null },
					{ action_id: 2, period: 1, clock: '09:50', action_type: '2pt', success: true, team: 'home', player: 'h1' },
					{ action_id: 3, period: 1, clock: '00:00', action_type: 'fixture', system_action_type: 'game_game_finished', sub_type: 'End', player: 'system-id', team: null }
				]
			}
		};
		const result = transformNblPbp('O2026_fixture-marker', payload, 'NBL2026');
		const first = JSON.parse(result.stints[0].home_lineup_hash);
		assert.deepEqual(first, ['h1', 'h2', 'h3', 'h4', 'h5'], 'the fixture marker never joins the lineup');
		assert.equal(result.events.filter((event) => event.player_id === null).length, 2, 'fixture markers stay in the event stream without an actor');
	});

	test('sortActionsChronologically should restore newest-first feeds and anchor clock-less markers', () => {
		const reversed = [
			{ action_id: 9, period: 2, clock: '09:50', action_type: 'main' },
			{ action_id: 8, period: 2, clock: null, sub_type: 'Confirmed', readable_action_type: 'Period - Period complete' },
			{ action_id: 7, period: 2, clock: null, sub_type: 'Pending', readable_action_type: 'Period - Period pending' },
			{ action_id: 6, period: 1, clock: '00:00', action_type: '2pt' },
			{ action_id: 5, period: 1, clock: '02:00', action_type: 'substitution', sub_type: 'In' }
		];
		const sorted = sortActionsChronologically(reversed);
		assert.deepEqual(sorted.map(a => a.action_id), [5, 6, 7, 9, 8], 'period-start markers sort before play, completion after');

		const result = transformNblPbp('O2026_reversed-game', { play_by_play: reversed }, 'NBL2026');
		const clocks = result.events.map(e => `${e.period}|${e.clock}`);
		assert.deepEqual(clocks, [
			'1|02:00', '1|00:00',
			'2|10:00', '2|09:50', '2|00:00'
		], 'clock-less markers resolve to period start/end and events are chronological');
		for (const stint of result.stints) {
			assert.ok(stint.start_clock >= stint.end_clock, `stint clocks are monotonic (${stint.start_clock} -> ${stint.end_clock})`);
		}
	});

	test('transformNblPbp should resolve and-one scorers when the feed records actions newest-first', () => {
		// Raw array is newest-first; action_id remains chronological (make 1, and-one 2).
		const payload = { play_by_play: [
			{ action_id: 4, period: 1, clock: '00:00', action_type: 'period', sub_type: 'End' },
			{ action_id: 2, period: 1, clock: '01:28', action_type: 'freeThrow', sub_type: '1Of1', success: true, team: 'home', player: 'scorer' },
			{ action_id: 1, period: 1, clock: '01:28', action_type: '2pt', sub_type: 'Layup', success: true, team: 'home', player: null },
			{ action_id: 3, period: 1, clock: '10:00', action_type: 'period', sub_type: 'Start' }
		] };
		const result = transformNblPbp('O2026_reversed-andone', payload, 'NBL2026');
		assert.equal(result.events.find(e => e.event_id === 'O2026_reversed-andone_pbp_1_1').player_id, 'scorer');
	});

	test('transformNblPbp carries a delayed period-start scoreboard correction into the prior period stint', () => {
		const actions = [
			{ action_id: 100, period: 3, clock: '10:00', action_type: 'period', sub_type: 'Start', score_1: 48, score_2: 49 },
			{ action_id: 900, period: 3, clock: '00:00', action_type: 'period', sub_type: 'End', score_1: 70, score_2: 75 },
			{ action_id: 901, period: 4, clock: '10:00', action_type: 'period', sub_type: 'Start', score_1: 70, score_2: 75 },
			{ action_id: 9, period: 4, clock: '10:00', action_type: 'possession', score_1: 72, score_2: 79 },
			{ action_id: 20, period: 4, clock: '09:00', action_type: '2pt', success: true, team: 'home', player: 'h1', score_1: 74, score_2: 79 },
			{ action_id: 902, period: 4, clock: '00:00', action_type: 'period', sub_type: 'End', score_1: 95, score_2: 97 },
		];
		const result = transformNblPbp('O2026_period-correction', { play_by_play: actions }, 'NBL2026');
		const pointsByPeriod = new Map();
		for (const stint of result.stints) {
			const points = pointsByPeriod.get(stint.period) || [0, 0];
			points[0] += stint.home_pts;
			points[1] += stint.away_pts;
			pointsByPeriod.set(stint.period, points);
		}
		assert.deepEqual(pointsByPeriod.get(3), [24, 30]);
		assert.deepEqual(pointsByPeriod.get(4), [23, 18]);
		assert.ok(result.stints.filter(stint => stint.period === 4).every(stint => stint.home_pts >= 0 && stint.away_pts >= 0));
		assert.deepEqual([result.events.at(-1).home_score, result.events.at(-1).away_score], [95, 97]);
	});

	test('NBL stint possession estimate ignores team-level duplicate rebound and turnover records', () => {
		const actions = [
			{ action_id: 1, period: 1, clock: '10:00', action_type: 'period', sub_type: 'Start' },
			{ action_id: 2, period: 1, clock: '09:50', action_type: '2pt', success: true, team: 'home', player: 'h1', score_1: 2, score_2: 0 },
			{ action_id: 3, period: 1, clock: '09:40', action_type: 'ORB', sub_type: 'Offensive', team: 'home' },
			{ action_id: 5, period: 1, clock: '09:10', action_type: 'TOV', team: 'away', player: 'a1' },
			{ action_id: 6, period: 1, clock: '00:00', action_type: 'period', sub_type: 'End' },
		];
		const result = transformNblPbp('O2026_team-stat-duplicates', { data: {
			home_team: { id: 'home' }, away_team: { id: 'away' },
			player_match_statistics: [
				...['h1', 'h2', 'h3', 'h4', 'h5'].map((id) => ({ period: '0', starter: true, player: { external_id: id }, team: { external_id: 'home' } })),
				...['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => ({ period: '0', starter: true, player: { external_id: id }, team: { external_id: 'away' } })),
			], play_by_play: actions,
		} }, 'NBL2026');

		assert.equal(result.stints.length, 1);
		assert.equal(result.stints[0].possessions, 2, 'the team-only ORB must not be counted as a second offensive rebound');
		const teamTurnoverOnly = transformNblPbp('O2026_team-tov', { play_by_play: [
			{ action_id: 1, period: 1, clock: '10:00', action_type: 'period', sub_type: 'Start' },
			{ action_id: 2, period: 1, clock: '09:00', action_type: 'TOV', team: 'away' },
			{ action_id: 3, period: 1, clock: '00:00', action_type: 'period', sub_type: 'End' },
		] }, 'NBL2026');
		assert.equal(teamTurnoverOnly.stints[0].possessions, 0, 'team-only duplicate TOV must not enter player-stat possession inputs');
	});

	test('transformNblPbp ignores a stale score decrease on a non-scoring action', () => {
		const result = transformNblPbp('O2026_stale-score', { play_by_play: [
			{ action_id: 1, period: 1, clock: '10:00', action_type: 'period', sub_type: 'Start', score_1: 0, score_2: 0 },
			{ action_id: 2, period: 1, clock: '00:00', action_type: '2pt', success: true, team: 'away', player: 'a1', score_1: 0, score_2: 2 },
			{ action_id: 3, period: 1, clock: '00:00', action_type: '2pt', success: false, team: 'home', player: 'h1', score_1: 0, score_2: 0 },
			{ action_id: 4, period: 1, clock: '00:00', action_type: 'period', sub_type: 'End', score_1: 0, score_2: 0 },
			{ action_id: 5, period: 2, clock: '10:00', action_type: 'period', sub_type: 'Start', score_1: 0, score_2: 2 },
			{ action_id: 6, period: 2, clock: '00:00', action_type: 'period', sub_type: 'End', score_1: 0, score_2: 2 },
		] }, 'NBL2026');
		assert.deepEqual([result.events.at(-1).home_score, result.events.at(-1).away_score], [0, 2]);
		assert.equal(result.stints.filter(stint => stint.period === 1).reduce((total, stint) => total + stint.away_pts, 0), 2);
	});

	test('dedupeNblActions removes verbatim repeats without dropping a corrected action', () => {
	const action = { action_id: 7, period: 1, clock: '09:30', action_type: '2pt', sub_type: 'layup', personId: 'p1', success: true };
	const corrected = { ...action, sub_type: 'dunk' };
	assert.deepEqual(dedupeNblActions([action, { ...action }, corrected]), [action, corrected]);
});

test('transformNblPbp does not double a stint when the provider repeats an action', () => {
	const shot = { action_id: 2, period: 1, clock: '09:30', action_type: '2pt', sub_type: 'layup', personId: 'p1', success: true, score_1: '2', score_2: '0' };
	const duplicate = JSON.parse(JSON.stringify(shot));
	const result = transformNblPbp('O2026_duplicate-actions', { play_by_play: [
		{ action_id: 1, period: 1, clock: '10:00', action_type: 'period', sub_type: 'Start' },
		shot,
		duplicate,
		{ action_id: 3, period: 1, clock: '00:00', action_type: 'period', sub_type: 'Confirmed' },
	] }, 'NBL2026');
	assert.equal(result.events.filter((event) => event.event_type === '2FGM').length, 1);
	assert.equal(result.stints.reduce((sum, stint) => sum + stint.possessions, 0), 1);
});

test('transformNblPbp should handle Tier 1 API payload and Tier 2 Webflow payload formats', () => {
		const t1Result = transformNblPbp('O2024_10002', mockTier1ApiPayload);
		assert.equal(t1Result.events.length, 2);
		assert.equal(t1Result.events[0].event_type, '3FGM');
		assert.equal(t1Result.events[0].home_score, 3);
		assert.equal(t1Result.events[1].event_type, 'SUB');

		const t2Result = transformNblPbp('O2024_10003', mockTier2WebflowPayload);
		assert.equal(t2Result.events.length, 1);
		assert.equal(t2Result.events[0].event_type, '2FGM');
		assert.equal(t2Result.events[0].home_score, 3);
		assert.equal(t2Result.events[0].away_score, 2);
	});

	test('NblPbpHarvester should return empty actions payload without throwing when no PBP feed is available', async () => {
		const harvester = new NblPbpHarvester({ bypassNetwork: false });
		const originalFetch = globalThis.fetch;
		globalThis.fetch = async () => ({
			ok: false,
			status: 404,
			json: async () => ({})
		});
		try {
			// Use a game ID that matches the real NBL format (O{year}_{uuid}) so parseFibaMatchId
			// extracts the full UUID code used for schedule matching and unplayedGameIds tracking.
			const res = await harvester.fetchNblPbp('O2026_unplayed-uuid', '2026');
			assert.deepEqual(res, {
				gameId: 'O2026_unplayed-uuid',
				competitionId: 'NBL2026',
				seasonYear: '2026',
				actions: []
			});
			assert.ok(harvester.unplayedGameIds.has('unplayed-uuid'));
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test('NblPbpHarvester should short-circuit interleague preseason games to an empty payload without feed requests', async () => {
		const harvester = new NblPbpHarvester({ bypassNetwork: false });
		const interleagueUuid = '00000000-0000-4000-8000-000000002100';
		const domesticUuid = '00000000-0000-4000-8000-000000002101';
		harvester.seasonMatchCache['2099'] = [
			{ id: 'reg-1', match_type: 'regular', home_team: { id: 'nbl-mel', name: 'Melbourne United' }, away_team: { id: 'nbl-syd', name: 'Sydney Kings' } },
			{ id: 'reg-2', match_type: 'regular', home_team: { id: 'nbl-per', name: 'Perth Wildcats' }, away_team: { id: 'nbl-adl', name: 'Adelaide 36ers' } },
			{ id: interleagueUuid, match_type: 'preseason', match_status: 'complete', external_media_id: '72016892', home_team: { id: 'nbl-per', name: 'Perth Wildcats' }, away_team: { id: 'intl-chiba', name: 'Chiba Jets' } },
			{ id: domesticUuid, match_type: 'preseason', match_status: 'complete', external_media_id: '72016893', home_team: { id: 'nbl-mel', name: 'Melbourne United' }, away_team: { id: 'nbl-per', name: 'Perth Wildcats' } }
		];
		const originalFetch = globalThis.fetch;
		const requestedUrls = [];
		const domesticCachePath = path.resolve(`data/raw/nbl/pbp/2099/O2099_${domesticUuid}.json`);
		const interleagueCachePath = path.resolve(`data/raw/nbl/pbp/2099/O2099_${interleagueUuid}.json`);
		await fs.rm(domesticCachePath, { force: true });
		await fs.rm(interleagueCachePath, { force: true });
		globalThis.fetch = async url => {
			requestedUrls.push(String(url));
			return { ok: true, status: 200, json: async () => ({ pbp: [{ actionNumber: 1 }] }) };
		};
		try {
			// Interleague exhibition: empty payload, zero feed requests, no cache file written.
			const res = await harvester.fetchNblPbp(`O2099_${interleagueUuid}`, '2099');
			assert.deepEqual(res, {
				gameId: `O2099_${interleagueUuid}`,
				competitionId: 'NBL2099',
				seasonYear: '2099',
				actions: []
			});
			assert.deepEqual(requestedUrls, [], 'interleague games must not touch Rosetta/FIBA feeds');

			// Domestic preseason remains eligible: the feed IS requested.
			const domesticPayload = await harvester.fetchNblPbp(`O2099_${domesticUuid}`, '2099');
			assert.equal(domesticPayload.source, 'fiba_livestats');
			assert.ok(requestedUrls.length > 0, 'domestic preseason games must still fetch PBP');
		} finally {
			globalThis.fetch = originalFetch;
			await fs.rm(domesticCachePath, { force: true });
		}
	});

	test('NblPbpHarvester.isInterleaguePreseasonGame should detect exhibitions and fail open on missing data', async () => {
		const harvester = new NblPbpHarvester({ bypassNetwork: false });
		const interleagueUuid = '00000000-0000-4000-8000-000000002100';
		harvester.seasonMatchCache['2099'] = [
			{ id: 'reg-1', match_type: 'regular', home_team: { id: 'nbl-mel', name: 'Melbourne United' }, away_team: { id: 'nbl-syd', name: 'Sydney Kings' } },
			{ id: interleagueUuid, match_type: 'preseason', home_team: { id: 'nbl-per', name: 'Perth Wildcats' }, away_team: { id: 'intl-chiba', name: 'Chiba Jets' } },
			{ id: '00000000-0000-4000-8000-000000002101', match_type: 'preseason', home_team: { id: 'nbl-mel', name: 'Melbourne United' }, away_team: { id: 'nbl-syd', name: 'Sydney Kings' } },
			{ id: '00000000-0000-4000-8000-000000002102', match_type: 'preseason', season: { season_type: 'in_season' }, home_team: { id: 'nbl-mel', name: 'Melbourne United' }, away_team: { id: 'intl-blu', name: 'B League United' } }
		];
		try {
			assert.equal(await harvester.isInterleaguePreseasonGame(`O2099_${interleagueUuid}`, '2099'), true);
			assert.equal(await harvester.isInterleaguePreseasonGame('O2099_00000000-0000-4000-8000-000000002101', '2099'), false, 'domestic preseason is not interleague');
			assert.equal(await harvester.isInterleaguePreseasonGame('O2099_00000000-0000-4000-8000-000000002102', '2099'), false, 'in-season tournament is not interleague');
			assert.equal(await harvester.isInterleaguePreseasonGame('O2099_unknown-id', '2099'), false, 'unknown games fail open');
			// Empty season index (e.g. schedule fetch returned nothing) fails open.
			harvester.seasonMatchCache['2098'] = [];
			assert.equal(await harvester.isInterleaguePreseasonGame(`O2099_${interleagueUuid}`, '2098'), false, 'empty season index fails open');
			// Missing index in bypass mode must fail open without any network call.
			harvester.bypassNetwork = true;
			delete harvester.seasonMatchCache['2098'];
			assert.equal(await harvester.isInterleaguePreseasonGame(`O2099_${interleagueUuid}`, '2098'), false, 'missing season index fails open without network');
		} finally {
			delete harvester.seasonMatchCache['2098'];
		}
	});
});

test.describe('NBL PBP Pipeline Integration Tests', () => {
	test('Full NBL PBP Pipeline Execution: Extract -> Transform -> Load -> SQLite Audit', async () => {
		const testLeague = 'nbl_pbp_test';
		const testYear = '2024';

		const scraper = new NblScraper({ boxscoreType: 'pbp' });
		scraper.getSeasonGameSlugs = async function() {
			this.gameSlugs = ['melbourne-united-vs-sydney-kings-O2024_10001'];
			return this;
		};

		// 1. Stage 1 Extract
		const extractedGameIds = await extractStage(scraper, testLeague, testYear, { boxscoreType: 'pbp' });
		assert.deepEqual(extractedGameIds, ['O2024_10001']);

		const rawFilePath = path.resolve(`data/raw/${testLeague}/pbp/${testYear}/O2024_10001.json`);
		const rawExists = await fs.access(rawFilePath).then(() => true).catch(() => false);
		assert.equal(rawExists, true);

		// 2. Stage 2 Transform
		const transformedData = await transformStage(testLeague, testYear, { boxscoreType: 'pbp' });
		assert.equal(transformedData.events.length, 4);
		assert.equal(transformedData.stints.length, 2);

		// 3. Stage 3 Load
		await loadStage(testLeague, testYear, transformedData, { boxscoreType: 'pbp' });

		// 4. Verification & Audit Queries in SQLite
		const db = await initDatabase(testLeague);
		try {
			const eventsCount = db.prepare('SELECT COUNT(*) as count FROM game_play_by_play WHERE game_id = ?').get('O2024_10001');
			assert.equal(eventsCount.count, 4);

			const maxHomeScore = db.prepare('SELECT MAX(home_score) as max_score FROM game_play_by_play WHERE game_id = ?').get('O2024_10001');
			assert.equal(maxHomeScore.max_score, 3);

			const stintsCount = db.prepare('SELECT COUNT(*) as count FROM game_stints WHERE game_id = ?').get('O2024_10001');
			assert.equal(stintsCount.count, 2);
		} finally {
			if (db) db.close();
		}
	});
});

test('NBL dead-ball rebound after a missed free throw is not a possession-ending event', () => {
	const payload = {
		play_by_play: [
			{ actionNumber: 1, period: 1, gt: '10:00', actionType: 'period', subType: 'start', text: 'Start of 1st Quarter', s1: 0, s2: 0 },
			{ actionNumber: 2, period: 1, gt: '09:00', actionType: 'freeThrow', success: false, personId: 'p1', tno: 'HOME', text: 'Free Throw Missed', s1: 0, s2: 0 },
			{ actionNumber: 3, period: 1, gt: '09:00', actionType: 'rebound', subType: 'offensive', personId: 'p2', tno: 'HOME', text: 'Offensive Rebound', s1: 0, s2: 0 },
		],
	};
	const { stints } = transformNblPbp('dead-ball-game', payload);
	assert.equal(stints.length, 1);
	// The free throw still weighs 0.44; the dead-ball rebound must not subtract a
	// possession that the official box score never counted.
	assert.equal(stints[0].possessions, 0.4);
	assert.equal(stints[0].duration_seconds, 60);
});
