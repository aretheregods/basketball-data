import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'node:os';
import path from 'path';
import { fileURLToPath } from 'url';
import { HTTPClient, validateSchema } from '#utils';
import { NBAScraper } from '../src/scrapers/nba/nba.mjs';
import { transformStage } from '../src/stages/2-transform.mjs';
import { loadStage, initDatabase } from '../src/stages/3-load.mjs';
import { syncStage } from '../src/stages/4-sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../');

const mockNBALeagueGameLogResponse = {
	lscd: [
		{
			mscd: {
				mon: "October",
				g: [
					{
						gid: "0022300001",
						gcode: "20231024/LALBOS",
						v: { ta: "LAL" },
						h: { ta: "BOS" }
					},
					{
						gid: "0022300002",
						gcode: "20231024/PHXGSW",
						v: { ta: "PHX" },
						h: { ta: "GSW" }
					},
					{
						gid: "0092300001", // Invalid prefix (should be filtered out!)
						gcode: "20231024/FOOBAR",
						v: { ta: "FOO" },
						h: { ta: "BAR" }
					}
				]
			}
		}
	]
};

const mockNBANextData = {
	props: {
		pageProps: {
			game: {
				gameId: "0022300001",
				gameStatus: 3,
				gameStatusText: "Final",
				homeTeam: {
					teamId: 1610612738,
					teamName: "Celtics",
					teamCity: "Boston",
					teamTricode: "BOS",
					statistics: {
						minutes: "PT200M",
						points: 108,
						fieldGoalsMade: 40,
						fieldGoalsAttempted: 85,
						threePointersMade: 12,
						threePointersAttempted: 32,
						freeThrowsMade: 16,
						freeThrowsAttempted: 20,
						reboundsOffensive: 12,
						reboundsDefensive: 30,
						reboundsTotal: 42,
						assists: 24,
						steals: 7,
						blocks: 6,
						turnovers: 11,
						foulsPersonal: 18,
						plusMinusPoints: 5
					},
					players: [
						{
							personId: 201142,
							firstName: "Kevin",
							familyName: "Durant",
							position: "F",
							comment: "",
							statistics: {
								minutes: "PT36M12.00S", // ISO-8601 format to test parser
								points: 25,
								fieldGoalsMade: 9,
								fieldGoalsAttempted: 18,
								threePointersMade: 2,
								threePointersAttempted: 5,
								freeThrowsMade: 5,
								freeThrowsAttempted: 6,
								reboundsOffensive: 2,
								reboundsDefensive: 6,
								reboundsTotal: 8,
								assists: 4,
								steals: 1,
								blocks: 2,
								turnovers: 3,
								foulsPersonal: 3,
								plusMinusPoints: 2
							}
						}
					]
				},
				awayTeam: {
					teamId: 1610612747,
					teamName: "Lakers",
					teamCity: "Los Angeles",
					teamTricode: "LAL",
					statistics: {
						minutes: "PT200M",
						points: 103,
						fieldGoalsMade: 38,
						fieldGoalsAttempted: 88,
						threePointersMade: 10,
						threePointersAttempted: 30,
						freeThrowsMade: 17,
						freeThrowsAttempted: 22,
						reboundsOffensive: 10,
						reboundsDefensive: 28,
						reboundsTotal: 38,
						assists: 21,
						steals: 8,
						blocks: 4,
						turnovers: 13,
						foulsPersonal: 20,
						plusMinusPoints: -5
					},
					players: [
						{
							personId: 2544,
							firstName: "LeBron",
							familyName: "James",
							position: "F",
							comment: "",
							statistics: {
								minutes: "PT35M01.00S", // ISO-8601 format includes one second of exposure.
								points: 21,
								fieldGoalsMade: 8,
								fieldGoalsAttempted: 16,
								threePointersMade: 1,
								threePointersAttempted: 4,
								freeThrowsMade: 4,
								freeThrowsAttempted: 6,
								reboundsOffensive: 1,
								reboundsDefensive: 7,
								reboundsTotal: 8,
								assists: 5,
								steals: 1,
								blocks: 1,
								turnovers: 4,
								foulsPersonal: 2,
								plusMinusPoints: -3
							}
						}
					]
				}
			}
		}
	}
};

const mockNBAGameHtmlResponse = `
<html>
<head>
<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(mockNBANextData)}</script>
</head>
<body></body>
</html>
`;

// Global fetch mocking helper
let fetchMock = null;
const originalFetch = globalThis.fetch;

test.before(() => {
	process.env.NODE_ENV = 'test';
	globalThis.fetch = async (url, config) => {
		if (fetchMock) {
			return fetchMock(url, config);
		}
		return originalFetch(url, config);
	};
});

test.after(() => {
	globalThis.fetch = originalFetch;
});

test.beforeEach(() => {
	fetchMock = null;
});

test.describe('NBAScraper & Pipeline Integration', () => {
	test('getSeasonGameSlugs should fetch, validate and map game slugs with prefix filters', async () => {
		const scraper = new NBAScraper();
		const testYear = '2023_test';
		const expectedCachePath = path.resolve('data/raw/nba', `schedule_${testYear}.json`);

		// Ensure we start with no existing cache for the isolated test year
		await fs.rm(expectedCachePath, { force: true });

		fetchMock = async (url, config) => {
			assert.match(url, /00_full_schedule\.json/);
			return {
				ok: true,
				status: 200,
				json: async () => mockNBALeagueGameLogResponse
			};
		};

		try {
			const result = await scraper.getSeasonGameSlugs(testYear);
			assert.equal(result, scraper);
			// 0092300001 should be filtered out! Only 0022300001 and 0022300002 are preserved.
			assert.deepEqual(scraper.gameSlugs, [
				'lal-vs-bos-0022300001',
				'phx-vs-gsw-0022300002'
			]);
		} finally {
			// Clean up generated schedule cache file to keep repo clean
			await fs.rm(expectedCachePath, { force: true });
		}
	});

	test('getSeasonGameSlugs should filter out unplayed future games from leagueSchedule format', async () => {
		const scraper = new NBAScraper();
		const testYear = '2099_test';
		const expectedCachePath = path.resolve('data/raw/nba', `schedule_${testYear}.json`);
		await fs.rm(expectedCachePath, { force: true });

		const mockScheduleLeagueV2 = {
			leagueSchedule: {
				seasonYear: "2099-00",
				gameDates: [
					{
						gameDate: "10/01/2099",
						games: [
							{
								gameId: "0029900001",
								gameStatus: 3,
								gameStatusText: "Final",
								gameDateTimeUTC: "2024-10-01T23:00:00Z",
								homeTeam: { teamTricode: "BOS" },
								awayTeam: { teamTricode: "NYK" }
							},
							{
								gameId: "0029900002",
								gameStatus: 1,
								gameStatusText: "7:00 pm ET",
								gameDateTimeUTC: "2099-10-01T23:00:00Z",
								homeTeam: { teamTricode: "LAL" },
								awayTeam: { teamTricode: "GSW" }
							},
							{
								gameId: "0029900003",
								gameStatus: 1,
								gameStatusText: "8:00 pm ET",
								postponedStatus: "Y",
								gameDateTimeUTC: "2024-10-01T23:00:00Z",
								homeTeam: { teamTricode: "MIA" },
								awayTeam: { teamTricode: "CHI" }
							}
						]
					}
				]
			}
		};

		fetchMock = async (url, config) => {
			if (url.includes('00_full_schedule.json')) {
				return { ok: false, status: 404 };
			}
			return {
				ok: true,
				status: 200,
				json: async () => mockScheduleLeagueV2
			};
		};

		try {
			await scraper.getSeasonGameSlugs(testYear);
			assert.deepEqual(scraper.gameSlugs, ['nyk-vs-bos-0029900001']);
		} finally {
			await fs.rm(expectedCachePath, { force: true });
		}
	});

	test('getSeasonGameSlugs should filter out unplayed future games from lscd format', async () => {
		const scraper = new NBAScraper();
		const testYear = '2098_test';
		const expectedCachePath = path.resolve('data/raw/nba', `schedule_${testYear}.json`);
		await fs.rm(expectedCachePath, { force: true });

		const mockHistorical = {
			lscd: [
				{
					mscd: {
						mon: "October",
						g: [
							{
								gid: "0029800001",
								gcode: "20241001/NYKBOS",
								st: "3",
								stt: "Final",
								gdte: "2024-10-01",
								v: { ta: "NYK", s: "100" },
								h: { ta: "BOS", s: "110" }
							},
							{
								gid: "0029800002",
								gcode: "20981001/GSWLAL",
								st: "1",
								stt: "7:00 pm ET",
								gdte: "2098-10-01",
								v: { ta: "GSW", s: "" },
								h: { ta: "LAL", s: "" }
							},
							{
								gid: "0029800003",
								gcode: "20241001/CHIMIA",
								st: "1",
								stt: "Postponed",
								ppdst: "P",
								gdte: "2024-10-01",
								v: { ta: "CHI", s: "" },
								h: { ta: "MIA", s: "" }
							}
						]
					}
				}
			]
		};

		fetchMock = async (url, config) => {
			return {
				ok: true,
				status: 200,
				json: async () => mockHistorical
			};
		};

		try {
			await scraper.getSeasonGameSlugs(testYear);
			assert.deepEqual(scraper.gameSlugs, ['nyk-vs-bos-0029800001']);
		} finally {
			await fs.rm(expectedCachePath, { force: true });
		}
	});

	test('getAPIBoxScore should fetch, validate against schema and return nested game state directly', async () => {
		const scraper = new NBAScraper();

		fetchMock = async (url, config) => {
			assert.match(url, /nba\.com\/game\//);
			return {
				ok: true,
				status: 200,
				text: async () => mockNBAGameHtmlResponse
			};
		};

		const data = await scraper.getAPIBoxScore('0022300001');
		assert.equal(data.gameId, "0022300001");
		assert.equal(data.homeTeam.teamName, "Celtics");
		assert.equal(data.awayTeam.teamName, "Lakers");
		assert.equal(data.homeTeam.players.length, 1);
		assert.equal(data.awayTeam.players.length, 1);
	});

	test('scrapeAndSaveBoxScore should write correct flat nested JSON to file', async () => {
		const scraper = new NBAScraper();
		const tempDir = path.join(PROJECT_ROOT, 'data/JSON/NBA_test_temp');

		fetchMock = async (url, config) => {
			return {
				ok: true,
				status: 200,
				text: async () => mockNBAGameHtmlResponse
			};
		};

		try {
			await fs.rm(tempDir, { recursive: true, force: true });

			const savedData = await scraper.scrapeAndSaveBoxScore('0022300001', 'traditional', tempDir);
			assert.equal(savedData.gameId, "0022300001");

			const expectedFilePath = path.join(tempDir, 'boxscore_0022300001_traditional.json');
			const fileExists = await fs.access(expectedFilePath).then(() => true).catch(() => false);
			assert.equal(fileExists, true);

			const fileContent = await fs.readFile(expectedFilePath, 'utf8');
			const parsedData = JSON.parse(fileContent);

			assert.deepEqual(parsedData, savedData);
		} finally {
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	test('getGameEndpoint and getGameUrl should return correct routing values', () => {
		const scraper = new NBAScraper();
		assert.equal(scraper.getGameEndpoint('0022300001'), '/game/0022300001');
		assert.equal(scraper.getGameUrl('0022300001'), 'https://www.nba.com/game/0022300001');
	});

	test('Duplicate NBA players deduplication test', async () => {
		const testYear = '1986';
		const rawDir = path.resolve('data/raw/nba', testYear);
		const transformedDir = path.resolve('data/transformed/nba', testYear);

		const gameWithDuplicates = JSON.parse(JSON.stringify(mockNBANextData.props.pageProps.game));
		// Add duplicate player entry for Kevin Durant
		gameWithDuplicates.homeTeam.players.push({
			personId: 201142,
			firstName: "Kevin",
			familyName: "Durant-Duplicate",
			position: "F",
			comment: "",
			statistics: {
				minutes: "", // empty minutes
				points: 0
			}
		});

		try {
			await fs.mkdir(rawDir, { recursive: true });
			await fs.writeFile(path.join(rawDir, '0022300001.json'), JSON.stringify(gameWithDuplicates), 'utf8');

			const transformed = await transformStage('nba', testYear);
			// Should only have 2 players: 1 home (Kevin Durant, since the duplicate is filtered out) + 1 away (LeBron James)
			assert.equal(transformed.players.length, 2);

			const kdPlayer = transformed.players.find(p => p.player_id === 201142);
			assert.equal(kdPlayer.player_name, "Kevin Durant"); // Kept the one with actual minutes
			assert.equal(kdPlayer.pts, 25);
		} finally {
			await fs.rm(rawDir, { recursive: true, force: true });
			await fs.rm(transformedDir, { recursive: true, force: true });
		}
	});

	test('Full Transform & Load Integration for NBA', async () => {
		const testYear = '1985'; // Custom year to keep SQL staging isolated
		const rawDir = path.resolve('data/raw/nba', testYear);
		const schedulePath = path.resolve('data/raw/nba', `schedule_${testYear}.json`);
		const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nba-etl-catalog-'));
		const databaseDirectory = path.join(tempRoot, 'sqlite');
		const tempDirectory = path.join(tempRoot, 'delta');
		const outputDirectory = path.join(tempRoot, 'transformed');

		try {
			await fs.mkdir(rawDir, { recursive: true });
			await fs.writeFile(path.join(rawDir, '0022300001.json'), JSON.stringify(mockNBANextData.props.pageProps.game), 'utf8');
			await fs.writeFile(schedulePath, JSON.stringify({ lscd: [{ mscd: { g: [
				{ gid: '0022300001', gcode: '20231024/LALBOS', gdte: '2023-10-24', gameStatus: 3, gameStatusText: 'Final', h: { tid: 1610612738, ta: 'BOS', s: '108' }, v: { tid: 1610612747, ta: 'LAL', s: '103' } },
				{ gid: '0022300002', gcode: '20231025/LALBOS', gdte: '2023-10-25', gameStatus: 1, gameStatusText: '8:00 pm ET', h: { tid: 1610612738, ta: 'BOS' }, v: { tid: 1610612747, ta: 'LAL' } },
			] } }] }), 'utf8');

			// 1. Run Transform Stage
			const transformed = await transformStage('nba', testYear, { outputDirectory });
			assert.equal(transformed.players.length, 2);
			assert.equal(transformed.teams.length, 2);
			assert.equal(transformed.games.length, 2);
			assert.equal(transformed.games[0].game_date, '2023-10-24');
			assert.equal(transformed.games[1].id, '0022300002');
			assert.equal(transformed.games[1].home_score, null);
			assert.equal(transformed.games[1].away_score, null);

			// Check ISO-8601 minutes conversion inside Transform
			const kdPlayer = transformed.players.find(p => p.player_id === 201142);
			assert.equal(kdPlayer.player_name, "Kevin Durant");
			assert.equal(kdPlayer.min, "36.2"); // PT36M12.00S converted to 36.2

			const lebronPlayer = transformed.players.find(p => p.player_id === 2544);
			assert.equal(lebronPlayer.player_name, "LeBron James");
			assert.ok(Math.abs(Number(lebronPlayer.min) - (35 + 1 / 60)) < 1e-12); // Preserve source second-level exposure.

			// Check team minutes parsed correctly
			const homeTeam = transformed.teams.find(t => t.team_id === 1610612738);
			assert.equal(homeTeam.min, "200"); // PT200M converted to 200

			// 2. Run Load Stage (This will verify NBA.sqlite creation and dynamic migrations)
			await loadStage('nba', testYear, transformed, { databaseDirectory });

			const db = await initDatabase('nba', '', databaseDirectory);
			try {
				const playerRows = db.prepare(`SELECT * FROM player_game_stats WHERE league = ? AND season = ? ORDER BY player_id`)
					.all('nba', testYear);
				assert.equal(playerRows.length, 2);
				assert.equal(playerRows[0].player_name, "LeBron James");
				assert.equal(playerRows[1].player_name, "Kevin Durant");
				assert.equal(playerRows[1].min, "36.2");
				assert.ok(Math.abs(Number(playerRows[0].min) - (35 + 1 / 60)) < 1e-12);

				const teamRows = db.prepare(`SELECT * FROM team_game_stats WHERE league = ? AND season = ? ORDER BY team_id`)
					.all('nba', testYear);
				assert.equal(teamRows.length, 2);
				assert.equal(teamRows[0].team_name, "Boston Celtics");
				const games = db.prepare(`SELECT * FROM games WHERE season_id = ? ORDER BY id`).all(testYear);
				assert.equal(games.length, 2);
				assert.equal(games[0].competition_id, 'nba');
				assert.equal(games[0].home_team_id, '1610612738');
				assert.equal(games[0].away_team_id, '1610612747');
				assert.equal(games[0].home_score, 108);
				assert.equal(games[0].away_score, 103);
				assert.equal(games[1].id, '0022300002');
				assert.equal(games[1].home_score, null);
				assert.equal(games[1].away_score, null);
				assert.equal(db.prepare('SELECT COUNT(*) AS count FROM competitions WHERE id = ?').get('nba').count, 1);
				assert.equal(db.prepare('SELECT COUNT(*) AS count FROM teams WHERE id IN (?, ?)').get('1610612738', '1610612747').count, 2);
			} finally {
				db.close();
			}

			await syncStage('nba', testYear, {
				databaseName: 'isolated-test-nba', databaseDirectory, tempDirectory,
			});
			const deltaFiles = await fs.readdir(tempDirectory);
			const artifactFiles = deltaFiles.filter((file) => file.endsWith('.sql') || file.endsWith('.manifest.json'));
			assert.equal(artifactFiles.length, 2);
			const sqlFile = artifactFiles.find((file) => file.endsWith('.sql'));
			assert.ok(artifactFiles.some((file) => file.endsWith('.manifest.json')));
			assert.ok(deltaFiles.some((file) => file.endsWith('.chunks')), 'the import batch must retain its chunk bundle');
			const deltaSql = await fs.readFile(path.join(tempDirectory, sqlFile), 'utf8');
			assert.match(deltaSql, /INSERT INTO games .*0022300002/s);

		} finally {
			// Cleanup generated raw paths; transformed output and SQLite stay isolated under tempRoot.
			await fs.rm(rawDir, { recursive: true, force: true });
			await fs.rm(schedulePath, { force: true });
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});
});
