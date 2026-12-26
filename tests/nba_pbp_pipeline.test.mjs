import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { NBAScraper } from '../src/scrapers/nba/nba.mjs';
import { extractStage } from '../src/stages/1-extract.mjs';
import { transformStage } from '../src/stages/2-transform.mjs';
import { loadStage, initDatabase } from '../src/stages/3-load.mjs';
import { transformNbaPbp, parseClockToSeconds, calculateGameSecondsRemaining } from '../src/scrapers/nba/pbp/NbaPbpTransformer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const mockCdnPbpResponse = {
	game: {
		gameId: "0022300001",
		actions: [
			{
				actionId: 1,
				period: 1,
				clock: "PT12M00.00S",
				actionType: 12, // Period start
				description: "Start of 1st Period",
				scoreHome: "0",
				scoreAway: "0"
			},
			{
				actionId: 2,
				period: 1,
				clock: "PT11M30.00S",
				actionType: 1, // Made Shot
				actionSubtype: 2,
				teamId: "1610612738",
				personId: "203935",
				description: "Tatum 26' 3PT Jump Shot (3 PTS) (Brown 1 AST)",
				scoreHome: "3",
				scoreAway: "0",
				isFieldGoal: 1,
				shotResult: "made",
				shotValue: 3,
				assistPersonId: "1628401",
				xLegacy: 15,
				yLegacy: 25,
				shotDistance: 26
			},
			{
				actionId: 3,
				period: 1,
				clock: "PT10M15.00S",
				actionType: 8, // Substitution
				teamId: "1610612738",
				personId: "203935",
				person2Id: "1628369",
				description: "SUB: White FOR Tatum",
				scoreHome: "3",
				scoreAway: "0"
			},
			{
				actionId: 4,
				period: 1,
				clock: "PT00M00.00S",
				actionType: 13, // Period end
				description: "End of 1st Period",
				scoreHome: "3",
				scoreAway: "0"
			}
		]
	}
};

const mockStatsApiPbpResponse = {
	resource: "playbyplay",
	parameters: { GameID: "0022300002" },
	resultSets: [
		{
			name: "PlayByPlay",
			headers: ["GAME_ID", "EVENTNUM", "EVENTMSGTYPE", "EVENTMSGACTIONTYPE", "PERIOD", "WCTIMESTRING", "PCTIMESTRING", "HOMEDESCRIPTION", "NEUTRALDESCRIPTION", "VISITORDESCRIPTION", "SCORE", "SCOREMARGIN", "PLAYER1_ID", "PLAYER1_TEAM_ID", "PLAYER2_ID"],
			rowSet: [
				["0022300002", 1, 12, 0, 1, "7:00 PM", "12:00", null, "Start Period", null, null, null, null, null, null],
				["0022300002", 2, 1, 1, 1, "7:01 PM", "11:15", "Jokic 2' Layup (2 PTS)", null, null, "2 - 0", "2", "203999", "1610612743", null],
				["0022300002", 3, 13, 0, 1, "7:12 PM", "00:00", null, "End Period", null, "2 - 0", "2", null, null, null]
			]
		}
	]
};

let fetchMock = null;
const originalFetch = globalThis.fetch;

test.before(async () => {
	process.env.NODE_ENV = 'test';
	globalThis.fetch = async (url, config) => {
		if (fetchMock) {
			return fetchMock(url, config);
		}
		return originalFetch(url, config);
	};
	await fs.rm(path.resolve(`data/raw/nba_pbp_test`), { recursive: true, force: true });
	await fs.rm(path.resolve(`data/transformed/nba_pbp_test`), { recursive: true, force: true });
	await fs.rm(path.resolve(`data/SQL/NBA_PBP_TEST.sqlite`), { force: true });
});

test.beforeEach(() => {
	fetchMock = null;
});

test.after(async () => {
	globalThis.fetch = originalFetch;
	await fs.rm(path.resolve(`data/raw/nba_pbp_test`), { recursive: true, force: true });
	await fs.rm(path.resolve(`data/transformed/nba_pbp_test`), { recursive: true, force: true });
	await fs.rm(path.resolve(`data/SQL/NBA_PBP_TEST.sqlite`), { force: true });
});

test.describe('NBA Play-by-Play Unit Tests', () => {
	test('parseClockToSeconds and calculateGameSecondsRemaining should accurately handle 12-minute quarters and OT', () => {
		// Period 1
		assert.equal(parseClockToSeconds('PT12M00.00S', 1), 720);
		assert.equal(calculateGameSecondsRemaining(1, 720), 2880); // (4-1)*720 + 720 = 2880
		assert.equal(parseClockToSeconds('PT11M42.50S', 1), 702.5);
		assert.equal(calculateGameSecondsRemaining(1, 702.5), 2862.5);

		// Period 4
		assert.equal(parseClockToSeconds('05:30', 4), 330);
		assert.equal(calculateGameSecondsRemaining(4, 330), 330);

		// Overtime (Period 5)
		assert.equal(parseClockToSeconds('05:00', 5), 300);
		assert.equal(calculateGameSecondsRemaining(5, 300), 300);
	});

	test('transformNbaPbp should clean CDN Live PBP JSON actions and generate derived 5-on-5 stints', () => {
		const result = transformNbaPbp('0022300001', mockCdnPbpResponse);

		assert.equal(result.events.length, 4);
		assert.equal(result.events[1].event_type, 1);
		assert.equal(result.events[1].home_score, 3);
		assert.equal(result.events[1].game_seconds_remaining, 2850); // Period 1 at 11:30 = 2850s total game remaining
		assert.equal(result.events[1].loc_x, 15);
		assert.equal(result.events[1].loc_y, 25);
		assert.equal(result.events[1].source_action_id, '2');
		assert.equal(result.events[1].source_provider, 'nba_cdn');
		assert.equal(result.events[1].transform_version, 'nba-pbp-v2');
		assert.equal(result.events[1].shot_value, 3);
		assert.equal(result.events[1].shot_result, 'made');
		assert.equal(result.events[1].assist_player_id, '1628401');
		assert.equal(result.events[1].assist_player_name, 'Brown');

		assert.equal(result.stints.length, 2);
		assert.equal(result.stints[0].game_id, '0022300001');
		assert.equal(result.stints[0].period, 1);
		assert.equal(result.stints[0].duration_seconds, 105); // 12:00 to 10:15
	});

	test('GameRotation period-start lineups re-seed each quarter after a missing break substitution', () => {
		const teamHome = 'H', teamAway = 'A';
		const homeStart = ['h1', 'h2', 'h3', 'h4', 'h5'];
		const awayStart = ['a1', 'a2', 'a3', 'a4', 'a5'];
		const homeSecond = ['h1', 'h2', 'h3', 'h4', 'h6'];
		const awaySecond = ['a1', 'a2', 'a3', 'a4', 'a6'];
		const rosterByTeam = {
			[teamHome]: [...homeStart, 'h6'].map((id) => ({ id, name: id })),
			[teamAway]: [...awayStart, 'a6'].map((id) => ({ id, name: id })),
		};
		const raw = { game: { actions: [
			{ actionNumber: 1, period: 1, clock: '12:00', actionType: 12, description: 'Start Period', scoreHome: '0', scoreAway: '0' },
			{ actionNumber: 2, period: 1, clock: '11:00', actionType: 1, teamId: teamHome, personId: 'h1', description: 'h1 Layup (2 PTS)', scoreHome: '2', scoreAway: '0' },
			{ actionNumber: 3, period: 1, clock: '00:00', actionType: 13, description: 'End Period', scoreHome: '2', scoreAway: '0' },
			{ actionNumber: 4, period: 2, clock: '12:00', actionType: 12, description: 'Start Period', scoreHome: '2', scoreAway: '0' },
			{ actionNumber: 5, period: 2, clock: '11:00', actionType: 1, teamId: teamHome, personId: 'h6', description: 'h6 Layup (2 PTS)', scoreHome: '4', scoreAway: '0' },
			{ actionNumber: 6, period: 2, clock: '00:00', actionType: 13, description: 'End Period', scoreHome: '4', scoreAway: '0' },
		] } };
		const context = { home: homeStart, away: awayStart, homeTeamId: teamHome, awayTeamId: teamAway, rosterByTeam,
			lineupsByPeriod: { 2: { home: homeSecond, away: awaySecond } } };
		const result = transformNbaPbp('0022300996', raw, 'NBA_TEST', context);

		const secondPeriodStints = result.stints.filter((stint) => stint.period === 2);
		assert.equal(secondPeriodStints.length, 1);
		assert.deepEqual(JSON.parse(secondPeriodStints[0].home_lineup_hash), [...homeSecond].sort());
		assert.deepEqual(JSON.parse(secondPeriodStints[0].away_lineup_hash), [...awaySecond].sort());
	});

	test('NBA CDN substitution resolver maps unique first-initial and surname aliases', () => {
		const raw = { game: { actions: [
			{ actionNumber: 1, period: 1, clock: '04:00', actionType: 8, teamId: 'H', personId: 'out',
				description: 'SUB: S. Jones FOR Braun' },
		] } };
		const result = transformNbaPbp('0022300997', raw, 'NBA_TEST', {
			home: [], away: [], homeTeamId: 'H', awayTeamId: 'A',
			rosterByTeam: { H: [{ id: 'in', name: 'Spencer Jones' }, { id: 'out', name: 'Christian Braun' }], A: [] },
		});

		assert.equal(result.events[0].secondary_player_id, 'in');
		const ambiguous = transformNbaPbp('0022300998', raw, 'NBA_TEST', {
			home: [], away: [], homeTeamId: 'H', awayTeamId: 'A',
			rosterByTeam: { H: [{ id: 'in', name: 'Spencer Jones' }, { id: 'other', name: 'Sam Jones' }, { id: 'out', name: 'Christian Braun' }], A: [] },
		});
		assert.equal(ambiguous.events[0].secondary_player_id, null, 'ambiguous initial-plus-surname aliases remain unresolved');
	});

	test('NBA CDN substitution resolver maps diacritic and transliteration aliases', () => {
		const raw = {
			source: 'hanaV3',
			actions: [
				{ actionNumber: 1, period: 1, clock: '12:00', actionType: 8, teamId: 'H', personId: 'out1', description: 'SUB: Poeltl FOR Out One' },
				{ actionNumber: 2, period: 1, clock: '11:00', actionType: 8, teamId: 'H', personId: 'out2', description: 'SUB: Schroder FOR Out Two' },
				{ actionNumber: 3, period: 1, clock: '10:00', actionType: 8, teamId: 'H', personId: 'out3', description: 'SUB: Pöltl FOR Out Three' },
			],
		};
		const result = transformNbaPbp('0022300999', raw, 'NBA_TEST', {
			home: [], away: [], homeTeamId: 'H', awayTeamId: 'A',
			rosterByTeam: {
				H: [
					{ id: 'poeltl', name: 'Jakob Pöltl' },
					{ id: 'schroder', name: 'Dennis Schröder' },
					{ id: 'out1', name: 'Out One' },
					{ id: 'out2', name: 'Out Two' },
					{ id: 'out3', name: 'Out Three' },
				],
				A: [],
			},
		});

		assert.equal(result.events[0].secondary_player_id, 'poeltl');
		assert.equal(result.events[1].secondary_player_id, 'schroder');
		assert.equal(result.events[2].secondary_player_id, 'poeltl');
	});

	test('ngss paired SUB out and SUB in rows apply as one same-clock batch swap', () => {
		const home = ['H1', 'H2', 'H3', 'H4', 'H5'];
		const away = ['A1', 'A2', 'A3', 'A4', 'A5'];
		const result = transformNbaPbp('0022300999', {
			source: 'ngss',
			actions: [
				{ actionNumber: 1, period: 1, clock: '12:00', actionType: 12, description: 'Start Period', scoreHome: '0', scoreAway: '0' },
				{ actionNumber: 2, period: 1, clock: '10:00', actionType: 8, teamId: 'HOME', personId: 'H1', description: 'SUB out: H1' },
				{ actionNumber: 3, period: 1, clock: '10:00', actionType: 8, teamId: 'HOME', personId: 'H6', description: 'SUB in: H6' },
				{ actionNumber: 4, period: 1, clock: '10:00', actionType: 8, teamId: 'HOME', personId: 'H2', description: 'SUB out: H2' },
				{ actionNumber: 5, period: 1, clock: '10:00', actionType: 8, teamId: 'HOME', personId: 'H7', description: 'SUB in: H7' },
				{ actionNumber: 6, period: 1, clock: '00:00', actionType: 13, description: 'End Period', scoreHome: '0', scoreAway: '0' },
			],
		}, 'NBA_TEST', {
			home, away, homeTeamId: 'HOME', awayTeamId: 'AWAY',
			rosterByTeam: {
				HOME: ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7'].map((id) => ({ id, name: id })),
				AWAY: away.map((id) => ({ id, name: id })),
			},
		});

		assert.equal(result.events[1].sub_type, 'out');
		assert.equal(result.events[2].sub_type, 'in');
		assert.equal(result.stints.length, 2);
		assert.deepEqual(JSON.parse(result.stints[0].home_lineup_hash), [...home].sort());
		assert.deepEqual(JSON.parse(result.stints[1].home_lineup_hash), ['H3', 'H4', 'H5', 'H6', 'H7']);
		assert.equal(result.stints[0].duration_seconds, 120);
		assert.equal(result.stints[1].duration_seconds, 600);
	});

	test('NBA period-start solver uses 720-second regulation and 300-second overtime lengths', () => {
		const home = ['H1', 'H2', 'H3', 'H4', 'H5'];
		const away = ['A1', 'A2', 'A3', 'A4', 'A5'];
		const result = transformNbaPbp('0022300999', {
			actions: [
				{ actionNumber: 1, period: 1, clock: '12:00', actionType: 12, description: 'Start Period', scoreHome: '0', scoreAway: '0' },
				{ actionNumber: 2, period: 1, clock: '11:00', actionType: 5, teamId: 'HOME', personId: 'H1', description: 'H1 Turnover' },
				{ actionNumber: 3, period: 1, clock: '10:00', actionType: 8, teamId: 'HOME', personId: 'H1', person2Id: 'H6', description: 'SUB: H6 FOR H1' },
				{ actionNumber: 4, period: 1, clock: '00:00', actionType: 13, description: 'End Period', scoreHome: '0', scoreAway: '0' },
				{ actionNumber: 5, period: 5, clock: '05:00', actionType: 12, description: 'Start OT', scoreHome: '0', scoreAway: '0' },
				{ actionNumber: 6, period: 5, clock: '04:00', actionType: 1, teamId: 'HOME', personId: 'H6', description: 'H6 Layup (2 PTS)', scoreHome: '2', scoreAway: '0' },
				{ actionNumber: 7, period: 5, clock: '03:00', actionType: 8, teamId: 'HOME', personId: 'H6', person2Id: 'H1', description: 'SUB: H1 FOR H6' },
				{ actionNumber: 8, period: 5, clock: '00:00', actionType: 13, description: 'End OT', scoreHome: '2', scoreAway: '0' },
			],
		}, 'NBA_TEST', {
			home, away, homeTeamId: 'HOME', awayTeamId: 'AWAY',
			rosterByTeam: {
				HOME: [...home, 'H6'].map((id) => ({ id, name: id })),
				AWAY: away.map((id) => ({ id, name: id })),
			},
			statsByPlayer: new Map([
				['H1', { upTime: 300 }],
				['H2', { upTime: 1020 }],
				['H3', { upTime: 1020 }],
				['H4', { upTime: 1020 }],
				['H5', { upTime: 1020 }],
				['H6', { upTime: 720 }],
				...away.map((id) => [id, { upTime: 1020 }]),
			]),
		});

		assert.equal(result.lineupResolution, 'box-minutes-solver');
		assert.equal(result.lineupResolutionReason, null);
		const overtimeStints = result.stints.filter((stint) => Number(stint.period) === 5);
		assert.equal(overtimeStints.reduce((sum, stint) => sum + stint.duration_seconds, 0), 300);
		assert.deepEqual(JSON.parse(overtimeStints[0].home_lineup_hash), ['H2', 'H3', 'H4', 'H5', 'H6']);
		assert.deepEqual(JSON.parse(overtimeStints[1].home_lineup_hash), ['H1', 'H2', 'H3', 'H4', 'H5']);
		assert.equal(overtimeStints[0].duration_seconds, 120);
		assert.equal(overtimeStints[1].duration_seconds, 180);
	});

	test('transformNbaPbp should clean Stats API PBP rowSet array and handle scores correctly', () => {
		const result = transformNbaPbp('0022300002', mockStatsApiPbpResponse);

		assert.equal(result.events.length, 3);
		assert.equal(result.events[1].event_type, 1);
		assert.equal(result.events[1].away_score, 2);
		assert.equal(result.events[1].home_score, 0);
		assert.equal(result.events[1].player_id, '203999');

		assert.equal(result.stints.length, 1);
		assert.equal(result.stints[0].away_pts, 2);
	});

	test('transformNbaPbp normalizes numeric field-goal miss actions to event type 2', () => {
		const result = transformNbaPbp('0022300003', {
			game: { actions: [
				{ actionNumber: 1, period: 1, clock: '11:00', actionType: 1, teamId: '1610612738', personId: '203935', description: "MISS J. Tatum 26' 3PT Jump Shot", scoreHome: 0, scoreAway: 0 },
				{ actionNumber: 2, period: 1, clock: '10:30', actionType: 1, teamId: '1610612738', personId: '203935', description: "J. Tatum 26' 3PT Jump Shot (3 PTS)", scoreHome: 3, scoreAway: 0 }
			] }
		});

		assert.equal(result.events[0].event_type, 2);
		assert.equal(result.events[0].is_scoring_play, 0);
		assert.equal(result.events[1].event_type, 1);
		assert.equal(result.events[1].is_scoring_play, 1);
	});

	test('stint possession estimate subtracts an offensive rebound inferred from exact cumulative counters', () => {
		const result = transformNbaPbp('0022300995', {
			actions: [
				{ actionNumber: 1, period: 1, clock: '12:00', actionType: 12, description: 'Start Period', scoreHome: '0', scoreAway: '0' },
				{ actionNumber: 2, period: 1, clock: '11:00', actionType: 2, teamId: 'H', personId: 'h1', description: 'MISS H1 shot', scoreHome: '0', scoreAway: '0' },
				{ actionNumber: 3, period: 1, clock: '10:59', actionType: 4, teamId: 'H', personId: 'h1', description: 'H1 REBOUND (Off:1 Def:0)', scoreHome: '0', scoreAway: '0' },
				{ actionNumber: 4, period: 1, clock: '10:30', actionType: 1, teamId: 'H', personId: 'h1', description: 'H1 made shot', scoreHome: '2', scoreAway: '0' },
				{ actionNumber: 5, period: 1, clock: '00:00', actionType: 13, description: 'End Period', scoreHome: '2', scoreAway: '0' },
			],
		});
		assert.equal(result.events[2].sub_type, null, 'the normalized source event remains faithful to its absent subtype');
		assert.equal(result.stints.reduce((sum, stint) => sum + stint.possessions, 0), 1);
	});

	test('transformNbaPbp retains HANA shot metadata and unresolved assist names', () => {
		const result = transformNbaPbp('0022300004', {
			source: 'hanaV3',
			actions: [
				{ actionId: 17, actionNumber: 23, period: 1, clock: '10:00', actionType: 'Made Shot', personId: 1, teamId: 10, shotValue: 3, shotResult: 'Made', description: 'Shooter 24\' 3PT Jump Shot (3 PTS) (Creator 1 AST)', scoreHome: 3, scoreAway: 0 },
				{ actionId: 18, actionNumber: 24, period: 1, clock: '09:30', actionType: 'Missed Shot', personId: 1, teamId: 10, shotValue: 3, shotResult: 'Missed', description: 'MISS Shooter 24\' 3PT Jump Shot', scoreHome: 3, scoreAway: 0 }
			]
		});

		assert.equal(result.events[0].source_action_id, '17');
		assert.equal(result.events[0].source_provider, 'hanaV3');
		assert.equal(result.events[0].transform_version, 'nba-pbp-v2');
		assert.equal(result.events[0].shot_value, 3);
		assert.equal(result.events[0].shot_result, 'Made');
		assert.equal(result.events[0].assist_player_id, null);
		assert.equal(result.events[0].assist_player_name, 'Creator');
		assert.equal(result.events[1].event_type, 2);
		assert.equal(result.events[1].shot_result, 'Missed');
	});

	test('period end closes stint duration before a malformed game-end clock', () => {
		const result = transformNbaPbp('0022300005', {
			actions: [
				{ actionNumber: 1, period: 1, clock: '12:00', actionType: 'period', description: 'Period Start' },
				{ actionNumber: 2, period: 1, clock: '00:02', actionType: 'substitution', description: 'SUB out: Player' },
				{ actionNumber: 3, period: 1, clock: '00:00', actionType: 'period', description: 'Period End' },
				{ actionNumber: 4, period: 1, clock: '19:59', actionType: 'game', description: 'Game End' }
			]
		});

		assert.equal(result.stints.reduce((sum, stint) => sum + stint.duration_seconds, 0), 720);
		assert.equal(result.stints.at(-1).duration_seconds, 2);
	});

	test('fetchNbaPbp should fetch from CDN Live endpoint', async () => {
		const os = await import('os');
		const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nba-pbp-fetch-'));
		let fetchedUrl = null;
		try {
			fetchMock = async (url) => {
				fetchedUrl = url;
				return {
					ok: true,
					status: 200,
					json: async () => mockCdnPbpResponse
				};
			};

			const harvester = new (await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs')).NbaPbpHarvester({ cacheRoot });
			const payload = await harvester.fetchNbaPbp('0022300001', '2023');

			assert.equal(fetchedUrl, 'https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_0022300001.json');
			assert.ok(payload);
		} finally {
			await fs.rm(cacheRoot, { recursive: true, force: true });
		}
	});

	test('Full NBA PBP Pipeline Execution: Extract -> Transform -> Load -> SQLite Audit', async () => {
		const testLeague = 'nba_pbp_test';
		const testYear = '2024';

		try {
			fetchMock = async (url) => {
				if (url.includes('playbyplay_0022300001.json')) {
					return {
						ok: true,
						status: 200,
						json: async () => mockCdnPbpResponse
					};
				}
				return {
					ok: false,
					status: 404
				};
			};

			const scraper = new NBAScraper({ boxscoreType: 'pbp' });
		scraper.getSeasonGameSlugs = async function() {
			this.gameSlugs = ['bos-vs-nyk-0022300001'];
			return this;
		};

		// 1. Stage 1 Extract
		const extractedGameIds = await extractStage(scraper, testLeague, testYear, { boxscoreType: 'pbp' });
		assert.deepEqual(extractedGameIds, ['0022300001']);

		const rawFilePath = path.resolve(`data/raw/${testLeague}/pbp/${testYear}/0022300001.json`);
		const rawExists = await fs.access(rawFilePath).then(() => true).catch(() => false);
		assert.equal(rawExists, true);

		// 2. Stage 2 Transform
		const transformedData = await transformStage(testLeague, testYear, { boxscoreType: 'pbp' });
		assert.equal(transformedData.events.length, 4);
		assert.equal(transformedData.stints.length, 0, 'unseeded NBA lineups must not be published as impact exposure');

		// 3. Stage 3 Load
		await loadStage(testLeague, testYear, transformedData, { boxscoreType: 'pbp' });

		// 4. Verification & Audit Queries in SQLite
		const db = await initDatabase(testLeague);
		try {
			const eventsCount = db.prepare('SELECT COUNT(*) as count FROM game_play_by_play WHERE game_id = ?').get('0022300001');
			assert.equal(eventsCount.count, 4);

			const maxHomeScore = db.prepare('SELECT MAX(home_score) as max_score FROM game_play_by_play WHERE game_id = ?').get('0022300001');
			assert.equal(maxHomeScore.max_score, 3);
			const metadata = db.prepare('SELECT source_action_id, source_provider, transform_version, shot_value, shot_result, assist_player_id, assist_player_name FROM game_play_by_play WHERE game_id = ? AND CAST(event_type AS INTEGER) = 1').get('0022300001');
			assert.deepEqual({ ...metadata }, {
				source_action_id: '2',
				source_provider: 'nba_cdn',
				transform_version: 'nba-pbp-v2',
				shot_value: 3,
				shot_result: 'made',
				assist_player_id: '1628401',
				assist_player_name: 'Brown'
			});

			const stintsCount = db.prepare('SELECT COUNT(*) as count FROM game_stints WHERE game_id = ?').get('0022300001');
			assert.equal(stintsCount.count, 0);
			} finally {
				if (db) db.close();
			}
		} finally {
		}
	});
});

test('transformNbaPbp seeds completed-game starters and carries substitutions across periods', () => {
	const starters = {
		home: ['H1', 'H2', 'H3', 'H4', 'H5'],
		away: ['A1', 'A2', 'A3', 'A4', 'A5'],
		homeTeamId: 'HOME',
		awayTeamId: 'AWAY',
		rosterByTeam: {
			HOME: [...['H1', 'H2', 'H3', 'H4', 'H5', 'H6'].map((id) => ({ id, name: `Player ${id}` }))],
			AWAY: ['A1', 'A2', 'A3', 'A4', 'A5'].map((id) => ({ id, name: `Player ${id}` })),
		},
	};
	const { events, stints } = transformNbaPbp('0022300998', {
		actions: [
			{ actionNumber: 1, period: 1, clock: '11:00', actionType: 'turnover', teamId: 'HOME', playerId: 'H1' },
			{ actionNumber: 2, period: 1, clock: '10:00', actionType: 'substitution', teamId: 'HOME', personId: 'H1', description: 'SUB out: H1' },
			{ actionNumber: 3, period: 1, clock: '10:00', actionType: 'substitution', teamId: 'HOME', personId: 'H6', description: 'SUB in: H6' },
			{ actionNumber: 4, period: 1, clock: '00:00', actionType: 'period', subType: 'end' },
			{ actionNumber: 5, period: 2, clock: '11:00', actionType: 'turnover', teamId: 'HOME', playerId: 'H6' },
			{ actionNumber: 6, period: 2, clock: '00:00', actionType: 'period', subType: 'end' },
		],
	}, 'NBA2024', starters);
	const firstPeriod = stints.find((stint) => stint.period === 1 && stint.duration_seconds > 0);
	const secondPeriod = stints.find((stint) => stint.period === 2 && stint.duration_seconds > 0);
	assert.deepEqual(JSON.parse(firstPeriod.home_lineup_hash), starters.home);
	assert.equal(events.find((event) => event.description === 'SUB in: H6')?.sub_type, 'in');
	assert.ok(JSON.parse(secondPeriod.home_lineup_hash).includes('H6'));
	assert.equal(JSON.parse(secondPeriod.home_lineup_hash).length, 5);
	assert.equal(JSON.parse(secondPeriod.away_lineup_hash).length, 5);
	assert.equal(stints.length, 3, 'two same-clock substitution rows should form one boundary, plus one close per period');
	assert.ok(stints.every((stint) => stint.duration_seconds > 0), 'same-clock substitution batches should not create phantom zero-duration stints');
});

test('lineup reconstruction quarantines a game after an on-court roster actor contradicts the carried lineup', () => {
	const starters = {
		home: ['H1', 'H2', 'H3', 'H4', 'H5'],
		away: ['A1', 'A2', 'A3', 'A4', 'A5'],
		homeTeamId: 'HOME',
		awayTeamId: 'AWAY',
		rosterByTeam: {
			HOME: ['H1', 'H2', 'H3', 'H4', 'H5'].map((id) => ({ id, name: id })),
			AWAY: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'].map((id) => ({ id, name: id })),
		},
	};
	const { stints } = transformNbaPbp('0022300997', {
		actions: [
			{ actionNumber: 1, period: 1, clock: '11:00', actionType: 'turnover', teamId: 'HOME', playerId: 'H1' },
			{ actionNumber: 2, period: 1, clock: '00:00', actionType: 'period', subType: 'end' },
			{ actionNumber: 3, period: 2, clock: '11:00', actionType: 'made shot', teamId: 'AWAY', playerId: 'A6' },
			{ actionNumber: 4, period: 2, clock: '00:00', actionType: 'period', subType: 'end' },
			{ actionNumber: 5, period: 3, clock: '11:00', actionType: 'turnover', teamId: 'HOME', playerId: 'H1' },
			{ actionNumber: 6, period: 3, clock: '00:00', actionType: 'period', subType: 'end' },
			{ actionNumber: 7, period: 4, clock: '00:00', actionType: 'game end', description: 'Game End' },
			{ actionNumber: 8, period: 4, clock: '00:00', actionType: 'period', subType: 'end' },
		],
	}, 'NBA2024', starters);
	const firstPeriod = stints.find((stint) => stint.period === 1);
	const contradictedPeriod = stints.find((stint) => stint.period === 2);
	const laterPeriod = stints.find((stint) => stint.period === 3);
	assert.equal(JSON.parse(firstPeriod.home_lineup_hash).length, 5);
	assert.deepEqual(JSON.parse(contradictedPeriod.home_lineup_hash), []);
	assert.deepEqual(JSON.parse(contradictedPeriod.away_lineup_hash), []);
	assert.deepEqual(JSON.parse(laterPeriod.home_lineup_hash), []);
	assert.deepEqual(JSON.parse(laterPeriod.away_lineup_hash), []);
});

test('NBA PBP timeouts cover both stalled requests and stalled response bodies', async () => {
	const { NbaPbpHarvester } = await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs');
	for (const stallBody of [false, true]) {
		let calls = 0;
		fetchMock = async (url, { signal }) => {
			calls++;
			if (calls > 1) return { ok: true, json: async () => mockStatsApiPbpResponse };
			const stalled = () => new Promise((resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
			return stallBody ? { ok: true, json: stalled } : stalled();
		};
		const harvester = new NbaPbpHarvester({ requestTimeoutMs: 20 });
		assert.deepEqual(await harvester.fetchNbaPbp('0022300999', 'pbp_timeout_test'), mockStatsApiPbpResponse);
		// The CDN feed is tried first, so a stalled CDN costs one attempt, a page attempt,
		// and then the Stats fallback that answers with JSON.
		assert.equal(calls, 3);
	}
});

test('NBA PBP rejects empty, invalid and unrelated responses and reaches the Stats API fallback', async () => {
	const { NbaPbpHarvester } = await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs');
	for (const invalid of [{ game: { actions: [] } }, { game: { actions: 'invalid' } }, { resultSets: [{ name: 'Other', rowSet: [[1]] }] }]) {
		let calls = 0;
		fetchMock = async () => {
			calls++;
			if (calls === 1) return { ok: true, text: async () => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { playByPlay: invalid } } })}</script>` };
			return { ok: true, json: async () => calls === 2 ? invalid : mockStatsApiPbpResponse };
		};
		assert.deepEqual(await new NbaPbpHarvester().fetchNbaPbp('0022300999', 'pbp_fallback_test'), mockStatsApiPbpResponse);
		assert.equal(calls, 3);
	}
});

test('NBA PBP reports every exhausted source', async () => {
	const { NbaPbpHarvester } = await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs');
	fetchMock = async () => ({ ok: false, status: 404 });
	await assert.rejects(new NbaPbpHarvester().fetchNbaPbp('0022300999', 'pbp_failure_test'), /All PBP sources failed.*cdn.nba.com.*www.nba.com.*stats.nba.com/);
});

test('NBA period-start rotation overrides a drifted play-by-play lineup', () => {
	const home = ['H1', 'H2', 'H3', 'H4', 'H5'];
	const away = ['A1', 'A2', 'A3', 'A4', 'A5'];
	const action = (period, clock, actionType, personId, teamId, description, scoreHome) => ({
		period, clock, actionType, personId, teamId, description, scoreHome, scoreAway: 0,
		shotValue: actionType === 1 ? 2 : undefined,
	});
	const raw = { game: { actions: [
		action(1, 'PT12M00.00S', 12, 0, 0, 'Start of 1st Period', 0),
		action(1, 'PT11M00.00S', 1, 'H1', 'HOME', 'H1 Layup (2 PTS)', 2),
		action(1, 'PT00M00.00S', 13, 0, 0, 'End of 1st Period', 2),
		action(2, 'PT12M00.00S', 12, 0, 0, 'Start of 2nd Period', 2),
		action(2, 'PT11M00.00S', 1, 'H6', 'HOME', 'H6 Layup (2 PTS)', 4),
		action(2, 'PT00M00.00S', 13, 0, 0, 'End of 2nd Period', 4),
	] } };
	const rotationIntervals = [
		...home.map((id) => ({ id, teamId: 'HOME', in: 0, out: 7200 })),
		...away.map((id) => ({ id, teamId: 'AWAY', in: 0, out: 14400 })),
		...home.slice(1).map((id) => ({ id, teamId: 'HOME', in: 7200, out: 14400 })),
		{ id: 'H6', teamId: 'HOME', in: 7200, out: 14400 },
	];
	const result = transformNbaPbp('0022600001', raw, 'NBA2026', {
		home, away, homeTeamId: 'HOME', awayTeamId: 'AWAY',
		rosterByTeam: {
			HOME: [...home, 'H6'].map((id) => ({ id, name: id })),
			AWAY: away.map((id) => ({ id, name: id })),
		},
		rotationIntervals,
	});
	const secondPeriod = result.stints.filter((stint) => Number(stint.period) === 2 && Number(stint.duration_seconds) > 0);
	assert.ok(secondPeriod.length > 0);
	for (const stint of secondPeriod) {
		const lineup = JSON.parse(stint.home_lineup_hash);
		assert.ok(lineup.includes('H6'), 'rotation puts H6 on the floor');
		assert.ok(!lineup.includes('H1'), 'rotation removes H1 at the period break');
	}
});

test('Stats API PBP is persisted and extraction continues after a failed game', async () => {
	const league = 'nba_pbp_test';
	const year = 'stats_fallback';
	const scraper = new NBAScraper({ boxscoreType: 'pbp', requestTimeoutMs: 20 });
	scraper.getSeasonGameSlugs = async function () {
		this.gameSlugs = ['0022300001', '0022300002'];
		return this;
	};
	scraper.fetchPbp = async gameId => {
		if (gameId === '0022300001') throw new Error('All sources unavailable');
		return mockStatsApiPbpResponse;
	};
	await extractStage(scraper, league, year, { boxscoreType: 'pbp' });
	const file = path.resolve(`data/raw/${league}/pbp/${year}/0022300002.json`);
	assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), mockStatsApiPbpResponse);
	await assert.rejects(fs.access(path.resolve(`data/raw/${league}/pbp/${year}/0022300001.json`)));
});

test('Every NBA PBP source times out and releases the game for retry', async () => {
	const { NbaPbpHarvester } = await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs');
	let calls = 0;
	fetchMock = async (url, { signal }) => {
		calls++;
		return new Promise((resolve, reject) => {
			signal.addEventListener('abort', () => reject(signal.reason), { once: true });
		});
	};
	await assert.rejects(new NbaPbpHarvester({ requestTimeoutMs: 10 }).fetchNbaPbp('0022300999', 'pbp_timeout_test'), /All PBP sources failed.*timed out/);
	assert.equal(calls, 3);
});

test('NBA PBP tries the CDN feed first and falls back to the page when the CDN is blocked', async () => {
	const { NbaPbpHarvester } = await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs');
	const urls = [];
	const playByPlay = { gameId: '0022600168', actions: mockCdnPbpResponse.game.actions };
	fetchMock = async (url, { signal }) => {
		urls.push(url);
		assert.ok(signal);
		if (url.includes('cdn.nba.com')) return { ok: false, status: 403 };
		assert.equal(url, 'https://www.nba.com/game/0022600168/play-by-play');
		return { ok: true, text: async () => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { playByPlay } } })}</script>` };
	};
	assert.deepEqual(await new NbaPbpHarvester().fetchNbaPbp('0022600168', 'page_source_test'), playByPlay);
	assert.match(urls[0], /^https:\/\/cdn\.nba\.com\/static\/json\/liveData\/playbyplay\/playbyplay_0022600168\.json$/);
	assert.equal(urls.length, 2);
});

test('NBA PBP reports a page shell without embedded data and uses the V3 Stats fallback', async () => {
	const { NbaPbpHarvester } = await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs');
	const urls = [];
	fetchMock = async url => {
		urls.push(url);
		if (urls.length === 1) return { ok: true, text: async () => '<html><head><title>NBA Game Center</title></head><body>Loading…</body></html>' };
		if (urls.length === 2) return { ok: false, status: 403 };
		return { ok: true, json: async () => mockStatsApiPbpResponse };
	};
	assert.deepEqual(await new NbaPbpHarvester().fetchNbaPbp('0022300999', 'page_shell_test'), mockStatsApiPbpResponse);
	assert.match(urls[2], /playbyplayv3\?GameID=0022300999/);
});

test('NBA PBP treats a capture that stops before the fourth period as mid-game', async () => {
	const { isFinalNbaPbpPayload } = await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs');
	const partial = {
		game: {
			gameId: '0022600158',
			actions: [
				{ actionId: 1, period: 1, clock: 'PT12M00.00S', actionType: 12, scoreHome: '0', scoreAway: '0' },
				{ actionId: 2, period: 2, clock: 'PT10M22.00S', actionType: 1, scoreHome: '55', scoreAway: '60' },
			],
		},
	};
	const unscore = { game: { actions: [{ period: 4, clock: 'PT00M00.00S', actionType: 13 }] } };
	const complete = {
		game: {
			gameId: '0022600158',
			actions: [
				{ actionId: 1, period: 1, clock: 'PT12M00.00S', actionType: 12, scoreHome: '0', scoreAway: '0' },
				{ actionId: 720, period: 4, clock: 'PT00M00.00S', actionType: 13, scoreHome: '112', scoreAway: '117' },
			],
		},
	};
	assert.equal(isFinalNbaPbpPayload(partial), false);
	assert.equal(isFinalNbaPbpPayload(unscore), false);
	assert.equal(isFinalNbaPbpPayload(complete), true);
	assert.equal(isFinalNbaPbpPayload({ game: { actions: [] } }), false);
});

test('NBA PBP refetches a cached mid-game capture when the catalog says the game is final', async () => {
	const { NbaPbpHarvester } = await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs');
	const os = await import('os');
	const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nba-pbp-final-'));
	const partial = {
		game: {
			gameId: '0022600158',
			actions: [{ actionId: 1, period: 2, clock: 'PT10M22.00S', actionType: 1, scoreHome: '55', scoreAway: '60' }],
		},
	};
	const complete = {
		game: {
			gameId: '0022600158',
			actions: [
				{ actionId: 1, period: 1, clock: 'PT12M00.00S', actionType: 12, scoreHome: '0', scoreAway: '0' },
				{ actionId: 720, period: 4, clock: 'PT00M00.00S', actionType: 13, scoreHome: '112', scoreAway: '117' },
			],
		},
	};
	await fs.mkdir(path.join(cacheRoot, '2026'), { recursive: true });
	await fs.writeFile(path.join(cacheRoot, '2026', '0022600158.json'), JSON.stringify(partial), 'utf8');
	let calls = 0;
	fetchMock = async (url) => {
		calls++;
		if (url.includes('/game/')) {
			return { ok: true, text: async () => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { playByPlay: complete.game.actions } } })}</script>` };
		}
		return { ok: true, json: async () => complete };
	};
	const result = await new NbaPbpHarvester({ cacheRoot }).fetchNbaPbp('0022600158', '2026', { expectFinal: true });
	assert.deepEqual(result.game.actions, complete.game.actions);
	assert.equal(calls, 1);
});

test('NBA PBP fails rather than returning a partial capture for a final game', async () => {
	const { NbaPbpHarvester } = await import('../src/scrapers/nba/harvesters/NbaPbpHarvester.mjs');
	const partial = { game: { gameId: '0022600159', actions: [{ actionId: 1, period: 2, clock: 'PT10M00.00S', actionType: 1 }] } };
	fetchMock = async (url) => {
		if (url.includes('/game/')) {
			return { ok: true, text: async () => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { playByPlay: partial.game.actions } } })}</script>` };
		}
		return { ok: true, json: async () => partial };
	};
	const harvester = new NbaPbpHarvester({ cacheRoot: '/tmp/nba-pbp-missing-cache' });
	await assert.rejects(
		harvester.fetchNbaPbp('0022600159', '2026', { expectFinal: true }),
		/All PBP sources failed for 0022600159/
	);
});
