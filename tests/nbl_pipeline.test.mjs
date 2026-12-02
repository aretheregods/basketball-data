process.env.NODE_ENV = 'test';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { NblScraper } from '../src/scrapers/nbl/NblScraper.mjs';
import { NblHarvester } from '../src/scrapers/nbl/harvesters/NblHarvester.mjs';
import { parseNblHtml } from '../src/scrapers/nbl/parsers/NblParser.mjs';
import { extractStage } from '../src/stages/1-extract.mjs';
import { transformStage } from '../src/stages/2-transform.mjs';
import { loadStage, initDatabase } from '../src/stages/3-load.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test.describe('Oceania NBL Scraper & Pipeline Integration', () => {
	const league = 'nbl_test';
	const year = '2024'; // Unique test year to isolate test runs

	test.before(async () => {
		await fs.rm(path.resolve('data/raw', league, year), { recursive: true, force: true });
		await fs.rm(path.resolve('data/transformed', league, year), { recursive: true, force: true });
	});

	test.after(async () => {
		await fs.rm(path.resolve('data/raw', league, year), { recursive: true, force: true });
		await fs.rm(path.resolve('data/transformed', league, year), { recursive: true, force: true });
	});

	test('NblHarvester should return mock slugs in test mode', async () => {
		const harvester = new NblHarvester();
		harvester.scraper = { bypassNetwork: true };
		const slugs = await harvester.getSeasonGameSlugs('2024');

		assert.ok(slugs.length > 0, 'Should return some slugs');
		assert.ok(slugs[0].includes('-O2024_'), 'Slugs must contain Oceania prefix segment');
		const sampleGameId = slugs[0].split('-').pop();
		assert.match(sampleGameId, /^O2024_\d+$/, 'gameId Segment must match NBL pattern');
	});

	test('NblHarvester should preserve all discovered IDs and mark explicitly scheduled games', async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = 'development';
		const harvester = new NblHarvester();
		harvester.scraper = { setGameUrl() {} };
		harvester.schedulePath = path.resolve('/tmp/nbl-harvester-schedule-test.json');
		await fs.rm(harvester.schedulePath, { force: true });
		const originalFetch = globalThis.fetch;
		let calls = 0;
		const requestedUrls = [];
		globalThis.fetch = async url => {
			calls += 1;
			requestedUrls.push(String(url));
			return {
				ok: true,
				json: async () => ({ data: [
					{ id: 21, match_slug: 'played-match', match_status: 'FINALIZED', home_team: { team_code: 'MEL' }, away_team: { team_code: 'SYD' } },
					{ id: 22, match_slug: 'scheduled-match', match_status: 'SCHEDULED', start_time_datetime: '2099-01-01T10:00:00Z', home_team: { team_code: 'MEL' }, away_team: { team_code: 'SYD' } },
					{ id: 25, match_slug: 'stale-scheduled-match', match_status: 'SCHEDULED', start_time_datetime: new Date(Date.now() - 86400000).toISOString(), home_team: { team_code: 'MEL' }, away_team: { team_code: 'SYD' } },
					{ id: 23, match_slug: 'scored-match', home_team_score: 80, away_team_score: 75 },
					{ id: 24, match_slug: 'zero-score-match', home_team_score: 0, away_team_score: 0 }
				] })
			};
		};
		try {
			const slugs = await harvester.getSeasonGameSlugs('2026');
			assert.deepEqual(slugs, ['played-match-O2026_21', 'scheduled-match-O2026_22', 'stale-scheduled-match-O2026_25', 'scored-match-O2026_23', 'zero-score-match-O2026_24']);
			assert.deepEqual([...harvester.scraper.unplayedGameIds], ['22']);
			assert.equal(harvester.scraper.schedule.data.length, 5);
			assert.ok(JSON.parse(await fs.readFile(harvester.schedulePath, 'utf8')).data.length === 5);
			assert.equal(calls, 2, 'should merge the all-games and regular-season schedules');
			assert.ok(requestedUrls.every(url => url.endsWith('?limit=500')), 'schedule requests should ask for a full season page');
		} finally {
			globalThis.fetch = originalFetch;
			process.env.NODE_ENV = originalNodeEnv;
			await fs.rm(harvester.schedulePath, { force: true });
		}
	});

	test('NblHarvester reuses the cached official schedule when Rosetta refresh fails', async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = 'development';
		const harvester = new NblHarvester();
		harvester.scraper = { setGameUrl() {} };
		harvester.schedulePath = path.resolve('/tmp/nbl-harvester-schedule-fallback-test.json');
		const cached = { source: 'nbl_rosetta', season: '2026', retrieved_at: '2026-11-20T00:00:00.000Z', data: [
			{ id: 'cached-1', match_slug: 'melbourne-vs-sydney', match_status: 'FINALIZED', home_team: { team_code: 'MEL' }, away_team: { team_code: 'SYD' } },
		] };
		await fs.writeFile(harvester.schedulePath, JSON.stringify(cached), 'utf8');
		const originalFetch = globalThis.fetch;
		globalThis.fetch = async () => { throw new Error('fixture provider outage'); };
		try {
			const slugs = await harvester.getSeasonGameSlugs('2026');
			assert.deepEqual(slugs, ['melbourne-vs-sydney-O2026_cached-1']);
			assert.deepEqual(harvester.scraper.schedule, cached);
			assert.equal(JSON.parse(await fs.readFile(harvester.schedulePath, 'utf8')).retrieved_at, cached.retrieved_at);
		} finally {
			globalThis.fetch = originalFetch;
			process.env.NODE_ENV = originalNodeEnv;
			await fs.rm(harvester.schedulePath, { force: true });
		}
	});

	test('NblHarvester should skip interleague preseason exhibitions but keep NBL-vs-NBL and in-season games', async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = 'development';
		const harvester = new NblHarvester();
		harvester.scraper = { setGameUrl() {} };
		harvester.schedulePath = path.resolve('/tmp/nbl-harvester-filter-test.json');
		await fs.rm(harvester.schedulePath, { force: true });
		const originalFetch = globalThis.fetch;
		const nblTeam = (name) => ({ id: `nbl-${name}`, team_code: name.toUpperCase(), name });
		const foreignTeam = (name) => ({ id: `intl-${name}`, team_code: name.toUpperCase().slice(0, 3), name });
		globalThis.fetch = async () => ({
			ok: true,
			json: async () => ({ data: [
				// Regular-season fixtures build the NBL team roster (fail-open foundation).
				{ id: 31, match_type: 'regular', match_slug: 'regular-match', match_status: 'FINALIZED', home_team: nblTeam('Melbourne United'), away_team: nblTeam('Sydney Kings') },
				{ id: 32, match_type: 'regular', match_slug: 'regular-match-2', match_status: 'FINALIZED', home_team: nblTeam('Perth Wildcats'), away_team: nblTeam('Adelaide 36ers') },
				// Domestic preseason: kept.
				{ id: 33, match_type: 'preseason', match_slug: 'domestic-preseason', match_status: 'FINALIZED', home_team: nblTeam('Melbourne United'), away_team: nblTeam('Perth Wildcats') },
				// Interleague preseason: skipped.
				{ id: 34, match_type: 'preseason', match_slug: 'interleague-exhibition', match_status: 'FINALIZED', home_team: nblTeam('Perth Wildcats'), away_team: foreignTeam('Chiba Jets') },
				// In-Season Tournament: kept unconditionally.
				{ id: 35, match_type: 'preseason', season: { season_type: 'in_season' }, match_slug: 'in-season-match', match_status: 'FINALIZED', home_team: nblTeam('Melbourne United'), away_team: foreignTeam('B League United') },
				// Missing match_type/team metadata: fails open, kept.
				{ id: 36, match_slug: 'metadata-less-match', match_status: 'FINALIZED' }
			] })
		});
		try {
			const slugs = await harvester.getSeasonGameSlugs('2026');
			assert.deepEqual(slugs, [
				'regular-match-O2026_31',
				'regular-match-2-O2026_32',
				'domestic-preseason-O2026_33',
				'in-season-match-O2026_35',
				'metadata-less-match-O2026_36'
			]);
			assert.ok(!slugs.some(slug => slug.includes('O2026_34')), 'interleague exhibition must not be discovered');
		} finally {
			globalThis.fetch = originalFetch;
			process.env.NODE_ENV = originalNodeEnv;
			await fs.rm(harvester.schedulePath, { force: true });
		}
	});

	test('NBL transform maps Rosetta schedule identity and excludes club preseason from the catalog', async () => {
		const fixtureLeague = 'nbl_test_catalog';
		const fixtureYear = '2026';
		const rawDir = path.resolve('data/raw', fixtureLeague, fixtureYear);
		const outputDirectory = path.resolve('data/transformed_test_nbl_catalog');
		await fs.rm(rawDir, { recursive: true, force: true });
		await fs.rm(path.join(outputDirectory, fixtureLeague), { recursive: true, force: true });
		await fs.mkdir(rawDir, { recursive: true });
		const rawGameId = 'O2026_fixture-regular';
		const player = (id, name, pts) => ({ playerId: id, playerName: name, statistics: { min: '10:00', pts, fgm: pts / 2, fga: pts, fg3m: 0, fg3a: 0, ftm: 0, fta: 0, oreb: 1, dreb: 1, reb: 2, ast: 1, stl: 0, blk: 0, tov: 0, pf: 0 } });
		const boxscore = {
			gameId: rawGameId,
			gameDate: '2026-10-01',
			homeTeam: { teamId: 'legacy-mel-id', teamName: 'Melbourne United', score: 80, players: [player('p-mel', 'Fixture Melbourne Player', 20)] },
			awayTeam: { teamId: 'legacy-syd-id', teamName: 'Sydney Kings', score: 75, players: [player('p-syd', 'Fixture Sydney Player', 18)] },
		};
		await fs.writeFile(path.join(rawDir, `${rawGameId}.json`), JSON.stringify(boxscore));
		const team = (name, code, externalId) => ({ id: `current-${code}`, external_id: externalId, name, team_code: code });
		const schedule = { data: [
			{ id: 'fixture-regular', match_type: 'regular', match_status: 'complete', start_time_datetime: '2026-10-01T09:00:00', venue: { timezone: 'Australia/Melbourne' }, home_score: '80', away_score: '75', home_team: team('Melbourne United', 'MEL', 'legacy-mel-id'), away_team: team('Sydney Kings', 'SYD', 'legacy-syd-id'), season: { name: 'NBL27', season_type: 'regular' } },
			{ id: 'fixture-blitz', match_type: 'preseason', match_status: 'scheduled', start_time_datetime: '2026-08-01T09:00:00', home_team: team('Melbourne United', 'MEL', 'legacy-mel-id'), away_team: team('Sydney Kings', 'SYD', 'legacy-syd-id'), season: { name: 'NBL Blitz', season_type: 'in_season' } },
			{ id: 'fixture-club-preseason', match_type: 'preseason', match_status: 'complete', start_time_datetime: '2026-08-02T09:00:00', home_team: team('Melbourne United', 'MEL', 'legacy-mel-id'), away_team: team('Sydney Kings', 'SYD', 'legacy-syd-id'), season: { name: 'NBL preseason', season_type: 'preseason' } },
		] };
		try {
			const result = await transformStage(fixtureLeague, fixtureYear, { schedule, outputDirectory });
			assert.deepEqual(result.games.map(game => game.id).sort(), ['O2026_fixture-blitz', rawGameId].sort());
			assert.equal(result.games.find(game => game.id === 'O2026_fixture-blitz').event_type, 'in_season_tournament');
			assert.equal(result.games.find(game => game.id === 'O2026_fixture-blitz').is_special_event, 1);
			assert.equal(result.games.find(game => game.id === rawGameId).home_score, 80);
			assert.equal(result.games.find(game => game.id === rawGameId).scheduled_start, '2026-09-30T23:00:00.000Z');
			assert.equal(result.catalog_teams.find(row => row.id === 'melbourne-united').abbreviation, 'MEL');
			assert.equal(result.catalog_teams.find(row => row.id === 'sydney-kings').abbreviation, 'SYD');
			assert.equal(result.teams.find(row => row.team_name === 'Melbourne United').team_id, 'melbourne-united');
			assert.equal(result.teams.find(row => row.team_name === 'Melbourne United').team_abbreviation, 'MEL');
			assert.equal(result.players[0].game_id, rawGameId);
			assert.ok(result.team_aliases.some(alias => alias.alias === 'legacy-mel-id' && alias.team_id === 'melbourne-united'));
		} finally {
			await fs.rm(rawDir, { recursive: true, force: true });
			await fs.rm(path.join(outputDirectory, fixtureLeague), { recursive: true, force: true });
		}
	});

	test('NBL transform includes finals fixtures but drops practice and test season types', async () => {
		const fixtureLeague = 'nbl_test_finals_catalog';
		const fixtureYear = '2026';
		const rawDir = path.resolve('data/raw', fixtureLeague, fixtureYear);
		const outputDirectory = path.resolve('data/transformed_test_nbl_finals_catalog');
		await fs.rm(path.join(outputDirectory, fixtureLeague), { recursive: true, force: true });
		await fs.mkdir(rawDir, { recursive: true });
		const team = (name, code) => ({ id: `schedule-${code}`, team_code: code, name });
		const schedule = { data: [
			{ id: 'fixture-final', match_type: 'final', match_status: 'complete', start_time_datetime: '2026-03-05T08:30:00', home_score: '96', away_score: '88', home_team: team('Melbourne United', 'MEL'), away_team: team('Sydney Kings', 'SYD'), season: { name: 'NBL27 Finals', season_type: 'finals' } },
			{ id: 'fixture-playoffs', match_type: 'playoffs', match_status: 'scheduled', start_time_datetime: '2026-03-08T08:30:00', home_team: team('Perth Wildcats', 'PER'), away_team: team('Illawarra Hawks', 'ILL'), season: { name: 'NBL27 Playoffs', season_type: 'postseason' } },
			{ id: 'fixture-practice', match_type: 'practice', match_status: 'complete', start_time_datetime: '2026-09-20T08:30:00', home_team: team('Melbourne United', 'MEL'), away_team: team('Sydney Kings', 'SYD'), season: { name: 'NBL practice', season_type: 'practice' } },
			{ id: 'fixture-test', match_type: 'test', match_status: 'complete', start_time_datetime: '2026-09-21T08:30:00', home_team: team('Melbourne United', 'MEL'), away_team: team('Sydney Kings', 'SYD'), season: { name: 'NBL test', season_type: 'test' } },
		] };
		try {
			const result = await transformStage(fixtureLeague, fixtureYear, { schedule, outputDirectory });
			const ids = result.games.map(game => game.id);
			assert.ok(ids.includes('O2026_fixture-final'), 'the finals game belongs in the season catalog');
			assert.ok(ids.includes('O2026_fixture-playoffs'), 'the playoffs game belongs in the season catalog');
			assert.ok(!ids.includes('O2026_fixture-practice'), 'practice fixtures are not league games');
			assert.ok(!ids.includes('O2026_fixture-test'), 'test fixtures are not league games');
			assert.equal(result.games.find(game => game.id === 'O2026_fixture-final').event_type, 'league_game');
			assert.deepEqual(result.authoritative_catalog_scopes, [{ competition_id: 'nbl', season_id: '2026' }]);
		} finally {
			await fs.rm(rawDir, { recursive: true, force: true });
			await fs.rm(path.join(outputDirectory, fixtureLeague), { recursive: true, force: true });
		}
	});

	test('extractStage should skip explicitly scheduled NBL games before scraper.request', async () => {
		const scraper = {
			gameSlugs: [],
			unplayedGameIds: new Set(['10003']),
			async getSeasonGameSlugs() {
				this.gameSlugs = ['melbourne-united-vs-sydney-kings-O2024_10003'];
			},
			getGameEndpoint() { throw new Error('request should be skipped'); },
			getGameUrl() { throw new Error('request should be skipped'); },
			async request() { throw new Error('request should be skipped'); }
		};
		const gameIds = await extractStage(scraper, 'nbl_test', '2024');
		assert.deepEqual(gameIds, ['O2024_10003']);
	});

	test('NblScraper should return correct unified schema mock data', async () => {
		const scraper = new NblScraper();
		const boxscore = await scraper.request('melbourne-united-vs-sydney-kings-O2024_10001');

		assert.equal(boxscore.gameId, 'melbourne-united-vs-sydney-kings-O2024_10001');
		assert.equal(boxscore.season, '2024');

		// Home team check
		assert.equal(boxscore.homeTeam.teamName, 'MELBOURNE UNITED');
		assert.equal(boxscore.homeTeam.score, 98);
		assert.ok(boxscore.homeTeam.players.length > 0);

		// Player stats checks
		const chrisGoulding = boxscore.homeTeam.players.find(p => p.playerName.includes('Chris Goulding'));
		assert.ok(chrisGoulding);
		assert.equal(chrisGoulding.playerId, 'chris-goulding');
		assert.equal(chrisGoulding.statistics.pts, 21);
		assert.equal(chrisGoulding.statistics.min, '28:15');
	});

	test('NblScraper should normalize official Rosetta player boxscore statistics', () => {
		const scraper = new NblScraper();
		const match = {
			start_time_datetime: '2026-11-15T04:00:00',
			home_score: '111', away_score: '102',
			home_team: { id: 'home-id', team_code: 'SYD', name: 'Sydney Kings' },
			away_team: { id: 'away-id', team_code: 'NZL', name: 'NZ Breakers' },
			player_match_statistics: [
				{ period: '0', participated: true, player: { id: 'p1', full_name: 'Home Player' }, team: { id: 'home-id' }, minutes: '15:36', points: 12, field_goals_made: 4, field_goals_attempted: 8, three_points_made: 2, three_points_attempted: 4, free_throws_made: 2, free_throws_attempted: 2, offensive_rebounds: 1, defensive_rebounds: 3, rebounds: 4, assists: 2, steals: 1, blocks: 0, turnovers: 1, fouls: 2 },
				{ period: '0', participated: true, player: { id: 'p2', full_name: 'Away Player' }, team: { id: 'away-id' }, minutes: '20:00', points: 9 }
			]
		};
		const result = scraper.normalizeRosettaBoxScore('O2026_match-uuid', '2026', match);
		assert.equal(result.gameDate, '2026-11-15');
		assert.equal(result.homeTeam.score, 111);
		assert.equal(result.homeTeam.players[0].statistics.pts, 12);
		assert.equal(result.homeTeam.players[0].statistics.fg3m, 2);
		assert.equal(result.awayTeam.players[0].playerName, 'Away Player');
	});

	test('NblScraper should backfill participants missing from player_match_statistics using calculated_player_statistics', () => {
		const scraper = new NblScraper();
		const match = {
			start_time_datetime: '2026-11-15T04:00:00',
			home_score: 20, away_score: 10,
			home_team: { id: 'home-id', external_id: 'home-id', name: 'Sydney Kings' },
			away_team: { id: 'away-id', external_id: 'away-id', name: 'NZ Breakers' },
			player_match_statistics: [
				{ period: '0', participated: true, player: { id: 'p1-internal', external_id: 'p1', full_name: 'Present Player' }, team: { id: 'home-id', external_id: 'home-id' }, minutes: '10:00', points: 12 },
				{ period: '0', participated: true, player: { id: 'p2', external_id: 'p2', full_name: 'Away Player' }, team: { id: 'away-id', external_id: 'away-id' }, minutes: '10:00', points: 10 }
			],
			calculated_player_statistics: [
				// Same participant as the primary list (matched via external_id, internal id differs): no duplicate.
				{ period: '0', player: { id: 'p1-internal', external_id: 'p1', first_name: 'Present', last_name: 'Player' }, team: { id: 'home-internal', external_id: 'home-id' }, minutes: 10, points: 12, field_goals_made: 4, field_goals_attempted: 8 },
				// Participant the primary list omits entirely: backfilled with a converted clock.
				{ period: '0', player: { id: 'p3-internal', external_id: 'p3', first_name: 'Missing', last_name: 'Scorer' }, team: { id: 'home-internal', external_id: 'home-id' }, minutes: 15.5, points: 8, field_goals_made: 3, field_goals_attempted: 5, three_points_made: 2, three_points_attempted: 3, free_throws_made: 0, free_throws_attempted: 0, offensive_rebounds: 1, defensive_rebounds: 2, rebounds: 3, assists: 1, steals: 0, blocks: 0, turnovers: 1, personal_fouls: 2 },
				// Zero participation evidence: DNP roster entry, must not become a phantom player.
				{ period: '0', player: { id: 'p4', external_id: 'p4', first_name: 'Did', last_name: 'NotPlay' }, team: { id: 'home-internal', external_id: 'home-id' }, minutes: 0, points: 0, field_goals_attempted: 0 }
			]
		};
		const result = scraper.normalizeRosettaBoxScore('O2026_match-uuid', '2026', match);

		assert.equal(result.homeTeam.players.length, 2, 'present player plus backfilled scorer, DNP excluded');
		const backfilled = result.homeTeam.players.find(p => p.playerId === 'p3');
		assert.ok(backfilled, 'omitted participant must be backfilled');
		assert.equal(backfilled.playerName, 'Missing Scorer');
		assert.equal(backfilled.statistics.pts, 8);
		assert.equal(backfilled.statistics.min, '15:30', 'decimal minutes must convert to MM:SS');
		assert.equal(backfilled.statistics.fg3m, 2);
		assert.equal(backfilled.statistics.reb, 3);
		assert.ok(result.homeTeam.players.some(p => p.playerId === 'p1'), 'existing participant is not duplicated');
		// Player sums now reconcile with the official team score.
		const homeSum = result.homeTeam.players.reduce((total, p) => total + p.statistics.pts, 0);
		assert.equal(homeSum, result.homeTeam.score);
	});

	test('NblScraper should credit unattributed and-one makes so player sums reconcile with the team score', () => {
		const scraper = new NblScraper();
		const buildMatch = (homeScore) => ({
			start_time_datetime: '2026-09-05T08:00:00',
			home_score: homeScore, away_score: 10,
			home_team: { id: 'home-id', external_id: 'home-id', name: 'South East Melbourne Phoenix' },
			away_team: { id: 'away-id', external_id: 'away-id', name: 'Brisbane Bullets' },
			player_match_statistics: [
				{ period: '0', participated: true, player: { id: 'sc', external_id: 'sc', full_name: 'Scorer Player' }, team: { id: 'home-id', external_id: 'home-id' }, minutes: '20:00', points: 10, field_goals_made: 4, field_goals_attempted: 8 },
				{ period: '0', participated: true, player: { id: 'aw', external_id: 'aw', full_name: 'Away Player' }, team: { id: 'away-id', external_id: 'away-id' }, minutes: '20:00', points: 10, field_goals_made: 4, field_goals_attempted: 8 }
			],
			play_by_play: [
				// The feed scores the basket but records no player on the make.
				{ action_id: 5, period: 2, clock: '01:28', action_type: '2pt', sub_type: 'Layup', success: true, team: { id: 'home-id', external_id: 'home-id' }, player: null, score_1: 12, score_2: 10 },
				// The and-one free throw taken by the fouled shooter identifies the scorer.
				{ action_id: 6, period: 2, clock: '01:28', action_type: 'freeThrow', sub_type: '1Of1', success: true, team: { id: 'home-id', external_id: 'home-id' }, player: { id: 'sc', external_id: 'sc', full_name: 'Scorer Player' }, score_1: 12, score_2: 10 }
			]
		});

		// Gap of 2: the unattributed make is credited to the and-one shooter.
		const reconciled = scraper.normalizeRosettaBoxScore('O2026_reconcile', '2026', buildMatch(12));
		const scorer = reconciled.homeTeam.players.find(p => p.playerId === 'sc');
		assert.equal(scorer.statistics.pts, 12, 'unattributed make must be credited to the and-one shooter');
		assert.equal(scorer.statistics.fgm, 5);
		assert.equal(scorer.statistics.fga, 9);
		const homeSum = reconciled.homeTeam.players.reduce((total, p) => total + p.statistics.pts, 0);
		assert.equal(homeSum, reconciled.homeTeam.score);
		assert.equal(reconciled.awayTeam.players[0].statistics.pts, 10, 'opposing team untouched');

		// Already-reconciled games must never be modified, even when an unattributed make exists.
		const untouched = scraper.normalizeRosettaBoxScore('O2026_reconcile', '2026', buildMatch(10));
		assert.equal(untouched.homeTeam.players.find(p => p.playerId === 'sc').statistics.pts, 10);
		assert.equal(untouched.homeTeam.players.find(p => p.playerId === 'sc').statistics.fgm, 4);
	});

	test('NblScraper HTML Parser should correctly parse NBL team names, scores, and player statistics from Proballers HTML', async () => {
		const sampleHtml = `
			<html>
			<body>
				<div class="header">
					<span>MELBOURNE UNITED</span>
					<div class="score">98 vs 92</div>
					<span>SYDNEY KINGS</span>
				</div>

				<div class="stats-section">
					<h2>MELBOURNE UNITED</h2>
					<table>
						<thead>
							<tr><th>Player</th><th>Min</th><th>FGM</th><th>FGA</th><th>3PM</th><th>3PA</th><th>FTM</th><th>FTA</th><th>OR</th><th>DR</th><th>REB</th><th>AST</th><th>STL</th><th>BLK</th><th>TO</th><th>PF</th><th>PTS</th></tr>
						</thead>
						<tbody>
							<tr>
								<td>Chris Goulding</td>
								<td>28:15</td>
								<td>7</td>
								<td>14</td>
								<td>5</td>
								<td>10</td>
								<td>2</td>
								<td>2</td>
								<td>0</td>
								<td>3</td>
								<td>3</td>
								<td>4</td>
								<td>1</td>
								<td>0</td>
								<td>2</td>
								<td>2</td>
								<td>21</td>
							</tr>
							<tr class="total">
								<td>Total</td>
								<td>200:00</td>
								<td>36</td>
								<td>70</td>
								<td>12</td>
								<td>28</td>
								<td>14</td>
								<td>18</td>
								<td>8</td>
								<td>24</td>
								<td>32</td>
								<td>18</td>
								<td>6</td>
								<td>2</td>
								<td>10</td>
								<td>15</td>
								<td>98</td>
							</tr>
						</tbody>
					</table>

					<h2>SYDNEY KINGS</h2>
					<table>
						<thead>
							<tr><th>Player</th><th>Min</th><th>FGM</th><th>FGA</th><th>3PM</th><th>3PA</th><th>FTM</th><th>FTA</th><th>OR</th><th>DR</th><th>REB</th><th>AST</th><th>STL</th><th>BLK</th><th>TO</th><th>PF</th><th>PTS</th></tr>
						</thead>
						<tbody>
							<tr>
								<td>Jaylen Adams</td>
								<td>32:10</td>
								<td>9</td>
								<td>18</td>
								<td>3</td>
								<td>7</td>
								<td>4</td>
								<td>5</td>
								<td>1</td>
								<td>4</td>
								<td>5</td>
								<td>7</td>
								<td>2</td>
								<td>1</td>
								<td>3</td>
								<td>3</td>
								<td>25</td>
							</tr>
							<tr class="total">
								<td>Total</td>
								<td>200:00</td>
								<td>33</td>
								<td>68</td>
								<td>10</td>
								<td>24</td>
								<td>16</td>
								<td>20</td>
								<td>6</td>
								<td>22</td>
								<td>28</td>
								<td>15</td>
								<td>5</td>
								<td>1</td>
								<td>12</td>
								<td>18</td>
								<td>92</td>
							</tr>
						</tbody>
					</table>
				</div>
			</body>
			</html>
		`;

		const boxscore = parseNblHtml(sampleHtml, 'melbourne-united', 'sydney-kings', 'melbourne-united-vs-sydney-kings-O2024_10001', '2024');

		assert.equal(boxscore.homeTeam.teamName, 'MELBOURNE UNITED');
		assert.equal(boxscore.awayTeam.teamName, 'SYDNEY KINGS');
		assert.equal(boxscore.homeTeam.score, 98);
		assert.equal(boxscore.awayTeam.score, 92);

		const goulding = boxscore.homeTeam.players.find(p => p.playerName === 'Chris Goulding');
		assert.ok(goulding, 'Should parse Chris Goulding successfully');
		assert.equal(goulding.statistics.pts, 21);
		assert.equal(goulding.statistics.min, '28:15');

		const adams = boxscore.awayTeam.players.find(p => p.playerName === 'Jaylen Adams');
		assert.ok(adams, 'Should parse Jaylen Adams successfully');
		assert.equal(adams.statistics.pts, 25);
		assert.equal(adams.statistics.min, '32:10');
	});

	test('NblScraper HTML Parser should return unplayed skeleton when HTML has no stats tables and indicates unplayed/not found', async () => {
		const unplayedHtml = `
			<html>
			<head><title>Chiba Jets v Perth Wildcats | NBL.com.au</title></head>
			<body>
				<script type="application/ld+json">
				{
					"@type": "SportsEvent",
					"eventStatus": "https://schema.org/EventScheduled"
				}
				</script>
				<div>Game not yet played</div>
			</body>
			</html>
		`;

		const boxscore = parseNblHtml(unplayedHtml, '', '', 'O2026_b21582c8-8950-11f1-8465-4b44b77db058', '2026');
		assert.equal(boxscore.gameId, 'O2026_b21582c8-8950-11f1-8465-4b44b77db058');
		assert.equal(boxscore.homeTeam.teamName, 'Unplayed');
		assert.equal(boxscore.awayTeam.teamName, 'Unplayed');
		assert.equal(boxscore.homeTeam.players.length, 0);
		assert.equal(boxscore.awayTeam.players.length, 0);
	});

	test('Full Oceania Pipeline Integration: Extract -> Transform -> Load', async () => {
		try {
			const scraper = new NblScraper();

			// 1. STAGE 1: Extract
			const gameIds = await extractStage(scraper, league, year);
			assert.ok(gameIds.length > 0);
			assert.ok(gameIds.includes('O2024_10001'));

			// 2. STAGE 2: Transform
			const transformed = await transformStage(league, year);
			assert.ok(transformed.players.length > 0);
			assert.ok(transformed.teams.length > 0);
			assert.equal(transformed.competitions[0].id, 'nbl');
			assert.ok(transformed.catalog_teams.length > 0);
			assert.ok(transformed.team_aliases.length > 0);
			assert.ok(transformed.catalog_players.length > 0);
			assert.ok(transformed.games.some(game => game.id === 'O2024_10001'));

			// Assert transformed records
			const goulding = transformed.players.find(p => p.player_id === 'chris-goulding');
			assert.ok(goulding);
			assert.equal(goulding.team_id, 'melbourne-united'); // resolved team ID from config/nbl_team_mappings.json
			assert.equal(goulding.pts, 21);
			assert.equal(goulding.min, '28.3'); // "28:15" parses to 28.3 minutes

			const adams = transformed.players.find(p => p.player_id === 'jaylen-adams');
			assert.ok(adams);
			assert.equal(adams.team_id, 'sydney-kings'); // resolved team ID
			assert.equal(adams.pts, 25);
			assert.equal(adams.min, '32.2'); // "32:10" parses to 32.2 minutes

			// 3. STAGE 3: Load
			await loadStage(league, year, transformed);

			// 4. Verify in Database
			const db = await initDatabase(league, 'nbl');
			try {
				const playerStats = db.prepare('SELECT * FROM player_game_stats WHERE league = ? AND season = ?').all('nbl', year);
				assert.ok(playerStats.length > 0);
				assert.ok(playerStats.some(p => p.player_name === 'Chris Goulding'));

				const teamStats = db.prepare('SELECT * FROM team_game_stats WHERE league = ? AND season = ?').all('nbl', year);
				assert.ok(teamStats.length > 0);
				assert.ok(teamStats.some(t => t.team_name === 'MELBOURNE UNITED'));
				assert.equal(db.prepare("SELECT COUNT(*) AS n FROM competitions WHERE id = 'nbl'").get().n, 1);
				assert.ok(db.prepare('SELECT COUNT(*) AS n FROM teams').get().n > 0);
				assert.ok(db.prepare('SELECT COUNT(*) AS n FROM team_aliases').get().n > 0);
				assert.ok(db.prepare('SELECT COUNT(*) AS n FROM players').get().n > 0);
				assert.equal(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'O2024_10001'").get().n, 1);
			} finally {
				db.close();
			}
		} catch (err) {
			console.error('DEBUGGING TEST ERROR:', err);
			throw err;
		}
	});
});
