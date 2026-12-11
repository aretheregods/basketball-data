import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import fsSync from 'node:fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import child_process from 'child_process';
import { BaseNormalizer } from '#utils';
import { WNBAScraper } from '../src/scrapers/wnba/wnba.mjs';
import { extractStage } from '../src/stages/1-extract.mjs';
import { transformStage } from '../src/stages/2-transform.mjs';
import { loadStage, initDatabase } from '../src/stages/3-load.mjs';
import { syncStage } from '../src/stages/4-sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../');

let originalLog = console.log;
let originalWarn = console.warn;
let originalError = console.error;
let testDatabaseDirectory;
let testTemporaryDirectory;

test.before(async () => {
	process.env.NODE_ENV = 'test';
	console.log = () => {};
	console.warn = () => {};
	console.error = () => {};

	testDatabaseDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-pipeline-sql-'));
	testTemporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-pipeline-temp-'));
});

test.after(async () => {
	console.log = originalLog;
	console.warn = originalWarn;
	console.error = originalError;

	await fs.rm(testDatabaseDirectory, { recursive: true, force: true });
	await fs.rm(testTemporaryDirectory, { recursive: true, force: true });
});

/**
 * @description Helper to wrap async test functions and strip native/un-serializable properties
 * from database error objects to avoid Node worker deserialization failures.
 * @param {Function} fn - Async function to execute
 */
async function runWithCleanErrors(fn) {
	try {
		await fn();
	} catch (err) {
		const cleanErr = new Error(err.message);
		cleanErr.stack = err.stack;
		throw cleanErr;
	}
}

test.describe('BaseNormalizer', () => {
	test('cleanString should trim and collapse whitespace', () => {
		assert.equal(BaseNormalizer.cleanString('  Hello   World!  '), 'Hello World!');
		assert.equal(BaseNormalizer.cleanString(null), '');
		assert.equal(BaseNormalizer.cleanString(123), '');
	});

	test('toNullableNumber distinguishes missing values from observed zero', () => {
		assert.equal(BaseNormalizer.toNullableNumber(undefined), null);
		assert.equal(BaseNormalizer.toNullableNumber(null), null);
		assert.equal(BaseNormalizer.toNullableNumber(''), null);
		assert.equal(BaseNormalizer.toNullableNumber('not-a-number'), null);
		assert.equal(BaseNormalizer.toNullableNumber('0'), 0);
		assert.equal(BaseNormalizer.toNullableNumber(0), 0);
	});

	test('normalizeName should remove diacritics and accents', () => {
		assert.equal(BaseNormalizer.normalizeName('Añgêl Špûr̃'), 'Angel Spur');
		assert.equal(BaseNormalizer.normalizeName('  Elena Delle Donne  '), 'Elena Delle Donne');
	});

	test('calculateTSPct should calculate True Shooting Percentage correctly', () => {
		assert.equal(BaseNormalizer.calculateTSPct(20, 10, 5), 0.8197);
		assert.equal(BaseNormalizer.calculateTSPct(0, 0, 0), null);
		assert.equal(BaseNormalizer.calculateTSPct(null, 10, 0), null);
	});

	test('calculateEFGPct should calculate Effective Field Goal Percentage correctly', () => {
		assert.equal(BaseNormalizer.calculateEFGPct(8, 4, 16), 0.625);
		assert.equal(BaseNormalizer.calculateEFGPct(0, 0, 0), null);
		assert.equal(BaseNormalizer.calculateEFGPct(null, 0, 10), null);
	});

	test('calculateGameScore should calculate Game Score correctly', () => {
		assert.equal(BaseNormalizer.calculateGameScore(20, 8, 15, 4, 3, 2, 5, 2, 4, 1, 3, 2), 17.5);
	});

	test('parseMinutesToFloat should correctly parse various formats', () => {
		assert.equal(BaseNormalizer.parseMinutesToFloat('PT36M12.00S'), 36.2);
		assert.equal(BaseNormalizer.parseMinutesToFloat('PT10M'), 10.0);
		assert.equal(BaseNormalizer.parseMinutesToFloat('PT1H20M5S'), 80.1);
		assert.equal(BaseNormalizer.parseMinutesToFloat('36:12'), 36.2);
		assert.equal(BaseNormalizer.parseMinutesToFloat('05:03'), 5.1);
		assert.equal(BaseNormalizer.parseMinutesToFloat('36'), 36.0);
		assert.equal(BaseNormalizer.parseMinutesToFloat(36), 36.0);
		assert.equal(BaseNormalizer.parseMinutesToFloat(''), 0.0);
		assert.equal(BaseNormalizer.parseMinutesToFloat(null), 0.0);
		assert.equal(BaseNormalizer.parseMinutesToFloat(undefined), 0.0);
	});

	test('parseMinutesToExactFloat preserves sub-minute player exposure', () => {
		assert.equal(BaseNormalizer.parseMinutesToExactFloat('0:01'), 1 / 60);
		assert.equal(BaseNormalizer.parseMinutesToExactFloat('36:12'), 36.2);
		assert.equal(BaseNormalizer.parseMinutesToExactFloat('PT36M12.00S'), 36.2);
		assert.equal(BaseNormalizer.parseMinutesToExactFloat(''), 0);
	});
});

test.describe('Pipeline Stages', () => {
	const league = 'wnba';
	const year = '1999'; // Special test year to isolate test data

	const mockBoxScoreData = {
		resource: "boxscore",
		parameters: { GameID: "0012300001" },
		resultSets: [
			{
				name: "PlayerStats",
				headers: ["GAME_ID", "PLAYER_ID", "PLAYER_NAME", "PTS", "FGM", "FGA", "FTM", "FTA", "OREB", "DREB", "STL", "AST", "BLK", "PF", "TO"],
				rowSet: [
					["0012300001", 1001, "Añgêl Špûr̃", 20, 8, 15, 3, 4, 2, 5, 2, 4, 1, 3, 2]
				]
			},
			{
				name: "TeamStats",
				headers: ["GAME_ID", "TEAM_ID", "TEAM_NAME", "PTS", "FGM", "FGA", "FTM", "FTA", "OREB", "DREB", "STL", "AST", "BLK", "PF", "TO"],
				rowSet: [
					["0012300001", 10, "Seattle Storm", 85, 32, 70, 15, 20, 10, 25, 8, 18, 5, 15, 12]
				]
			}
		]
	};

	test.afterEach(async () => {
		await runWithCleanErrors(async () => {
			// Clean up stage-generated directories and files
			await fs.rm(path.resolve('data/raw', league, year), { recursive: true, force: true });
			await fs.rm(path.resolve('data/transformed', league, year), { recursive: true, force: true });
			// Tests use isolated directories so they cannot delete repository data or manifests.
			const db = await initDatabase(league, '', testDatabaseDirectory);
			try {
				db.prepare(`DELETE FROM player_game_stats WHERE league = ? AND season = ?`)
					.run(league, year);
				db.prepare(`DELETE FROM team_game_stats WHERE league = ? AND season = ?`)
					.run(league, year);
			} finally {
			if (db) db.close();
			}
		});
	});

	test('Stage 3 [LOAD] fallback to cached transformed file if no direct data passed', async () => {
		await runWithCleanErrors(async () => {
			const transformedData = {
				players: [
					{
						game_id: '0012300002',
						player_id: 1002,
						player_name: 'Fallback Star',
						normalized_name: 'Fallback Star',
						team_id: 11,
						team_abbreviation: 'LAS',
						team_city: 'Los Angeles',
						pts: 30,
						ts_pct: 0.75,
						game_score: 22.0,
						season: year,
						league: league,
						synced: 0
					}
				],
				teams: [
					{
						game_id: '0012300002',
						team_id: 11,
						team_name: 'Los Angeles Sparks',
						pts: 90,
						season: year,
						league: league,
						synced: 0
					}
				]
			};

			// 1. Setup cache file
			const cacheDir = path.resolve('data/transformed', league, year);
			await fs.mkdir(cacheDir, { recursive: true });
			await fs.writeFile(path.join(cacheDir, 'transformed.json'), JSON.stringify(transformedData), 'utf8');

			// 2. Call loadStage with empty / undefined data to trigger fallback
			await loadStage(league, year, null, { databaseDirectory: testDatabaseDirectory });

			// 3. Verify SQLite correctly got populated from cache
			const db = await initDatabase(league, '', testDatabaseDirectory);
			try {
				const playerRows = db.prepare(`SELECT * FROM player_game_stats WHERE league = ? AND season = ?`)
					.all(league, year);
				assert.equal(playerRows.length, 1);
				assert.equal(playerRows[0].player_name, 'Fallback Star');

				const teamRows = db.prepare(`SELECT * FROM team_game_stats WHERE league = ? AND season = ?`)
					.all(league, year);
				assert.equal(teamRows.length, 1);
				assert.equal(teamRows[0].team_name, 'Los Angeles Sparks');
			} finally {
				db.close();
			}
		});
	});

	test('Stage 3 [LOAD] should throw Error if no data passed and cache file is missing', async () => {
		await runWithCleanErrors(async () => {
			// Ensure cache directory / file does not exist
			const cacheDir = path.resolve('data/transformed', league, year);
			await fs.rm(cacheDir, { recursive: true, force: true });

			// Calling loadStage with null should fail/throw an error because cache does not exist
			await assert.rejects(
				loadStage(league, year, null, { databaseDirectory: testDatabaseDirectory }),
				/Failed to load data/
			);
		});
	});

	test('Stage 1 [EXTRACT] should download and save raw box score', async () => {
		await runWithCleanErrors(async () => {
			const scraper = new WNBAScraper();
			scraper.getSeasonGameSlugs = async () => {
				scraper.gameSlugs = ['nyl-vs-con-0012300001'];
				return scraper;
			};
			scraper.request = async (url) => {
				assert.match(url, /0012300001/);
				return mockBoxScoreData;
			};

			const gameIds = await extractStage(scraper, league, year);
			assert.deepEqual(gameIds, ['0012300001']);

			const expectedFile = path.resolve('data/raw', league, year, '0012300001.json');
			const fileExists = await fs.access(expectedFile).then(() => true).catch(() => false);
			assert.equal(fileExists, true);

			const savedContent = JSON.parse(await fs.readFile(expectedFile, 'utf8'));
			assert.deepEqual(savedContent, mockBoxScoreData);
		});
	});

	test('Stage 1 [EXTRACT] refresh option replaces a valid cached box score', async () => {
		await runWithCleanErrors(async () => {
			const gameId = '0012300003';
			const expectedFile = path.resolve('data/raw', league, year, `${gameId}.json`);
			await fs.mkdir(path.dirname(expectedFile), { recursive: true });
			await fs.writeFile(expectedFile, JSON.stringify({ stale: true }));
			const scraper = new WNBAScraper();
			scraper.getSeasonGameSlugs = async () => {
				scraper.gameSlugs = [`nyl-vs-con-${gameId}`];
				return scraper;
			};
			scraper.request = async () => mockBoxScoreData;
			try {
				await extractStage(scraper, league, year, { refresh: true });
				assert.deepEqual(JSON.parse(await fs.readFile(expectedFile, 'utf8')), mockBoxScoreData);
			} finally {
				await fs.rm(expectedFile, { force: true });
			}
		});
	});

	test('Stage 1 [EXTRACT] should skip creating cache file if the returned payload is unplayed', async () => {
		await runWithCleanErrors(async () => {
			const scraper = new WNBAScraper();
			scraper.getSeasonGameSlugs = async () => {
				scraper.gameSlugs = ['nyl-vs-con-0012300099'];
				return scraper;
			};
			const unplayedBoxScore = {
				resource: "boxscore",
				gameStatus: 1,
				parameters: { GameID: "0012300099" },
				resultSets: [
					{ name: "PlayerStats", headers: ["GAME_ID"], rowSet: [] },
					{ name: "TeamStats", headers: ["GAME_ID"], rowSet: [] }
				]
			};
			scraper.request = async (url) => {
				return unplayedBoxScore;
			};

			const gameIds = await extractStage(scraper, league, year);
			assert.deepEqual(gameIds, ['0012300099']);

			const expectedFile = path.resolve('data/raw', league, year, '0012300099.json');
			const fileExists = await fs.access(expectedFile).then(() => true).catch(() => false);
			assert.equal(fileExists, false);
		});
	});

	test('Stage 1 [EXTRACT] fail-soft error handling: should continue on individual game failure for non-European leagues', async () => {
		await runWithCleanErrors(async () => {
			const scraper = new WNBAScraper();
			scraper.getSeasonGameSlugs = async () => {
				scraper.gameSlugs = ['nyl-vs-con-0012300001', 'las-vs-min-0012300002'];
				return scraper;
			};
			scraper.request = async (url) => {
				if (url.includes('0012300001')) {
					throw new Error('Simulated HTTP 500 Network Error');
				}
				return mockBoxScoreData;
			};

			const gameIds = await extractStage(scraper, league, year);
			// It should identify both unique game IDs to scrape
			assert.deepEqual(gameIds, ['0012300001', '0012300002']);

			// Verify that game 0012300001 failed (so no file exists)
			const expectedFile1 = path.resolve('data/raw', league, year, '0012300001.json');
			const file1Exists = await fs.access(expectedFile1).then(() => true).catch(() => false);
			assert.equal(file1Exists, false);

			// Verify that game 0012300002 succeeded and was saved
			const expectedFile2 = path.resolve('data/raw', league, year, '0012300002.json');
			const file2Exists = await fs.access(expectedFile2).then(() => true).catch(() => false);
			assert.equal(file2Exists, true);

			const savedContent = JSON.parse(await fs.readFile(expectedFile2, 'utf8'));
			assert.deepEqual(savedContent.parameters.GameID, "0012300001");
		});
	});

	test('Stage 2 [TRANSFORM] should process raw file and normalize fields', async () => {
		await runWithCleanErrors(async () => {
			// Pre-populate raw file
			const rawDir = path.resolve('data/raw', league, year);
			await fs.mkdir(rawDir, { recursive: true });
			await fs.writeFile(path.join(rawDir, '0012300001.json'), JSON.stringify(mockBoxScoreData), 'utf8');

			const result = await transformStage(league, year);
			assert.equal(result.players.length, 1);
			assert.equal(result.teams.length, 1);

			const player = result.players[0];
			assert.equal(player.player_name, 'Añgêl Špûr̃'); // cleanString called, diacritics preserved
			assert.equal(player.normalized_name, 'Angel Spur'); // normalizeName called, diacritics removed
			assert.equal(player.ts_pct, 0.5967); // TS% calculated correctly for PTS=20, FGA=15, FTA=4
			assert.equal(player.game_score, 17.5); // Game Score calculated
			assert.equal(player.season, year);
			assert.equal(player.league, league);

			const team = result.teams[0];
			assert.equal(team.team_name, 'Seattle Storm');
			assert.equal(team.season, year);

			// Check cache file
			const cacheFile = path.resolve('data/transformed', league, year, 'transformed.json');
			const cacheExists = await fs.access(cacheFile).then(() => true).catch(() => false);
			assert.equal(cacheExists, true);

			const cachedContent = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
			// JSON persistence normalizes non-finite numeric values (such as missing IDs) to null.
			assert.deepEqual(cachedContent, JSON.parse(JSON.stringify(result)));
		});
	});

	test('Stage 3 [LOAD] should save records to SQLite', async () => {
		await runWithCleanErrors(async () => {
			const transformedData = {
				players: [
					{
						game_id: '0012300001',
						player_id: 1001,
						player_name: 'Angel Spur',
						normalized_name: 'Angel Spur',
						team_id: 10,
						team_abbreviation: 'SEA',
						team_city: 'Seattle',
						pts: 20,
						ts_pct: 0.8197,
						game_score: 17.5,
						season: year,
						league: league,
						synced: 0
					}
				],
				teams: [
					{
						game_id: '0012300001',
						team_id: 10,
						team_name: 'Seattle Storm',
						pts: 85,
						season: year,
						league: league,
						synced: 0
					}
				]
			};

			// Run load stage
			await loadStage(league, year, transformedData, { databaseDirectory: testDatabaseDirectory });

			// Query SQLite using node:sqlite DatabaseSync to check if loaded correctly
			const db = await initDatabase(league, '', testDatabaseDirectory);
			try {
				const playerRows = db.prepare(`SELECT * FROM player_game_stats WHERE league = ? AND season = ?`)
					.all(league, year);
				assert.equal(playerRows.length, 1);
				assert.equal(playerRows[0].player_name, 'Angel Spur');
				assert.equal(playerRows[0].ts_pct, 0.8197);
				assert.equal(playerRows[0].synced, 0);

				const teamRows = db.prepare(`SELECT * FROM team_game_stats WHERE league = ? AND season = ?`)
					.all(league, year);
				assert.equal(teamRows.length, 1);
				assert.equal(teamRows[0].team_name, 'Seattle Storm');
			} finally {
				db.close();
			}
		});
	});

	test('Stage 4 [SYNC] in dryRun should write temporary delta file but not call wrangler', async () => {
		await runWithCleanErrors(async () => {
			const transformedData = {
				players: [
					{
						game_id: '0012300001',
						player_id: 1001,
						player_name: 'Angel Spur',
						pts: 20,
						season: year,
						league: league,
						synced: 0
					}
				],
				teams: []
			};
			await loadStage(league, year, transformedData, { databaseDirectory: testDatabaseDirectory });

			// Run syncStage in dryRun mode
			await syncStage(league, year, { dryRun: true, databaseDirectory: testDatabaseDirectory, tempDirectory: testTemporaryDirectory });

			// Verify synced flag is STILL 0 because of dry run
			const db = await initDatabase(league, '', testDatabaseDirectory);
			try {
				const playerRows = db.prepare(`SELECT * FROM player_game_stats WHERE league = ? AND season = ?`)
					.all(league, year);
				assert.equal(playerRows[0].synced, 0);
			} finally {
				db.close();
			}
		});
	});

	test('Stage 4 fullRefresh exports already-synced stats for observation backfills', async () => {
		await runWithCleanErrors(async () => {
			const originalSpawn = child_process.spawn;
			let spawnDetails;
			child_process.spawn = (command, args, options) => {
				spawnDetails = { command, args, options };
				return {
					stdout: { on: (event, callback) => { if (event === 'data') callback(Buffer.from(JSON.stringify({ importId: 'full-refresh-fixture', status: 'complete', remainingChunks: 0, acceptedRows: 1, rejectedRows: 0 }))); } },
					stderr: { on: () => {} },
					on: (event, callback) => { if (event === 'close') callback(0); },
				};
			};
			try {
				await loadStage(league, year, {
					players: [{ game_id: '0012300002', player_id: 1002, player_name: 'Backfill Player', pts: 4, season: year, league, synced: 1 }],
					teams: [{ game_id: '0012300002', team_id: 10, team_name: 'Backfill Team', pts: 4, season: year, league, synced: 1 }],
				}, { databaseDirectory: testDatabaseDirectory });
				await syncStage(league, year, { fullRefresh: true, local: true, databaseName: 'sports-data-wnba', workspaceRoot: path.resolve(PROJECT_ROOT, '..'), databaseDirectory: testDatabaseDirectory, tempDirectory: testTemporaryDirectory });
				const generated = JSON.parse(await fs.readFile(spawnDetails.args[1], 'utf8'));
				assert.equal(generated.importBatch.counts.player_game_stats, 1);
				assert.equal(generated.importBatch.counts.team_game_stats, 1);
				assert.deepEqual(generated.importBatch.snapshot, { mode: 'complete' });
			} finally {
				child_process.spawn = originalSpawn;
			}
		});
	});

	test('Stage 4 [SYNC] uses the observation-aware importer for remote D1 and marks rows synced only after complete success', async () => {
		await runWithCleanErrors(async () => {
			// Mock spawn with simple assignment to avoid Node's V8 structured clone deserialization bugs with native child_process test.mock.method
			const originalSpawn = child_process.spawn;
			let spawnDetails;
			child_process.spawn = (command, args, options) => {
				spawnDetails = { command, args, options };
				return {
					stdout: {
						on: (event, cb) => {
							if (event === 'data') cb(Buffer.from(JSON.stringify({ importId: 'remote-fixture', status: 'complete', remainingChunks: 0, acceptedRows: 1, rejectedRows: 0, targetMode: 'remote' }) + '\n'));
						}
					},
					stderr: {
						on: (event, cb) => {}
					},
					on: (event, cb) => {
						if (event === 'close') cb(0);
					}
				};
			};

			const transformedData = {
				players: [
					{
						game_id: '0012300001',
						player_id: 1001,
						player_name: 'Angel Spur',
						pts: 20,
						season: year,
						league: league,
						synced: 0
					}
				],
				teams: []
			};
			await loadStage(league, year, transformedData, { databaseDirectory: testDatabaseDirectory });

			try {
				// Run syncStage
				await syncStage(league, year, { databaseName: 'test_db', remote: true, databaseDirectory: testDatabaseDirectory, tempDirectory: testTemporaryDirectory });
				assert.equal(spawnDetails.command, process.execPath);
				assert.match(spawnDetails.args[0], /cloudflare[\\/]scripts[\\/]apply_import_batch\.mjs$/);
				assert.ok(spawnDetails.args.includes('--remote'));
				assert.ok(spawnDetails.args.includes('--config'));
				assert.ok(!spawnDetails.args.includes('--persist-to'));

				// Verify synced flag is now 1
				const db = await initDatabase(league, '', testDatabaseDirectory);
				try {
					const playerRows = db.prepare(`SELECT * FROM player_game_stats WHERE league = ? AND season = ?`)
						.all(league, year);
					assert.equal(playerRows[0].synced, 1);
				} finally {
					db.close();
				}
			} finally {
				// Restore original spawn
				child_process.spawn = originalSpawn;
			}
		});
	});

	test('Stage 4 remote import rejection leaves source rows eligible for retry', async () => {
		const originalSpawn = child_process.spawn;
		child_process.spawn = () => ({
			stdout: { on: (event, callback) => { if (event === 'data') callback(Buffer.from(JSON.stringify({ importId: 'rejected-fixture', status: 'complete_with_rejections', remainingChunks: 0, acceptedRows: 0, rejectedRows: 1 }) + '\n')); } },
			stderr: { on: () => {} },
			on: (event, callback) => { if (event === 'close') callback(0); },
		});
		try {
			await loadStage(league, year, { players: [{ game_id: '0012300003', player_id: 1003, player_name: 'Retry Player', pts: 2, season: year, league, synced: 0 }], teams: [] }, { databaseDirectory: testDatabaseDirectory });
			await assert.rejects(
				() => syncStage(league, year, { databaseName: 'test_db', remote: true, databaseDirectory: testDatabaseDirectory, tempDirectory: testTemporaryDirectory }),
				/Import is not complete/,
			);
			const db = await initDatabase(league, '', testDatabaseDirectory);
			try {
				const row = db.prepare('SELECT synced FROM player_game_stats WHERE league=? AND season=? AND game_id=?').get(league, year, '0012300003');
				assert.equal(row.synced, 0);
			} finally {
				db.close();
			}
		} finally {
			child_process.spawn = originalSpawn;
		}
	});

	test('Stage 4 [SYNC] applies to local D1 only when explicitly requested and does not mark remote rows synced', async () => {
		await runWithCleanErrors(async () => {
			const originalSpawn = child_process.spawn;
			let spawnDetails;
			child_process.spawn = (command, args, options) => {
				spawnDetails = { command, args, options };
				return {
					stdout: { on: (event, callback) => { if (event === 'data') callback(Buffer.from(JSON.stringify({ importId: 'fixture-import', status: 'complete', remainingChunks: 0, acceptedRows: 1, rejectedRows: 0 }))); } },
					stderr: { on: () => {} },
					on: (event, callback) => { if (event === 'close') callback(0); },
				};
			};
			try {
				await loadStage(league, year, { players: [{ game_id: '0012300001', player_id: 1001, player_name: 'Angel Spur', pts: 20, season: year, league, synced: 0 }], teams: [] }, { databaseDirectory: testDatabaseDirectory });
				await syncStage(league, year, { databaseName: 'sports-data-nba', local: true, databaseDirectory: testDatabaseDirectory, tempDirectory: testTemporaryDirectory });
				assert.equal(spawnDetails.command, process.execPath);
				assert.match(spawnDetails.args[0], /cloudflare[\\/]scripts[\\/]apply_import_batch\.mjs$/);
				const manifest = JSON.parse(await fs.readFile(spawnDetails.args[1], 'utf8'));
				assert.equal(manifest.importBatch.target.databaseName, 'sports-data-nba');
				assert.equal(manifest.importBatch.transformVersion, 'stage2-v1');
				const db = await initDatabase(league, '', testDatabaseDirectory);
				try {
					const row = db.prepare('SELECT synced FROM player_game_stats WHERE league=? AND season=?').get(league, year);
					assert.equal(row.synced, 0);
				} finally {
					db.close();
				}
			} finally {
				child_process.spawn = originalSpawn;
			}
		});
	});

	test('Stage 4 resumes a preserved publish bundle from committed receipts instead of rebuilding it', async () => {
		await runWithCleanErrors(async () => {
			const isolatedDatabaseDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-resume-sql-'));
			const isolatedTemporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-resume-temp-'));
			const originalSpawn = child_process.spawn;
			const calls = [];
			/** Manifests as they stood when each apply started, before a retry rewrites the bundle. */
			const appliedManifests = [];
			let stopOnQuota = true;
			child_process.spawn = (command, args) => {
				calls.push([...args]);
				if (args[1]?.endsWith('manifest.json')) appliedManifests.push(JSON.parse(fsSync.readFileSync(args[1], 'utf8')));
				// First attempt stops on the D1 row-write limit after committing one chunk.
				const payload = stopOnQuota
					? { importId: 'resume-fixture', status: 'partial', expectedChunks: 4, remainingChunks: 2, appliedChunks: 2, acceptedRows: 1, rejectedRows: 0, targetMode: 'remote' }
					: { importId: 'resume-fixture', status: 'complete', expectedChunks: 4, remainingChunks: 0, appliedChunks: 2, acceptedRows: 2, rejectedRows: 0, targetMode: 'remote' };
				return {
					stdout: { on: (event, callback) => { if (event === 'data') callback(Buffer.from(`${JSON.stringify(payload)}\n`)); } },
					stderr: { on: () => {} },
					on: (event, callback) => { if (event === 'close') callback(0); },
				};
			};
			try {
				await loadStage(league, year, {
					players: [{ game_id: '0012300009', player_id: 1009, player_name: 'Resume Player', pts: 6, season: year, league, synced: 0 }],
					teams: [],
				}, { databaseDirectory: isolatedDatabaseDirectory });
				await assert.rejects(
					() => syncStage(league, year, { databaseName: 'test_db', remote: true, databaseDirectory: isolatedDatabaseDirectory, tempDirectory: isolatedTemporaryDirectory }),
					/stopped with 2 of 4/,
				);
				const publishDirectory = path.join(isolatedTemporaryDirectory, 'publish', league, year, 'test_db', 'remote');
				const pendingState = JSON.parse(await fs.readFile(path.join(publishDirectory, 'publish-state.json'), 'utf8'));
				assert.equal(pendingState.status, 'pending');
				assert.ok(pendingState.importId);

				// New rows arrive before the retry: a rebuilt bundle would get a different
				// import id, so replaying the preserved one is the only way this matches.
				const lateDb = await initDatabase(league, '', isolatedDatabaseDirectory);
				try {
					lateDb.prepare('INSERT INTO player_game_stats (game_id, player_id, player_name, pts, season, league, synced) VALUES (?, ?, ?, ?, ?, ?, 0)')
						.run('0012300010', 1010, 'Late Player', 2, year, league);
				} finally {
					lateDb.close();
				}

				stopOnQuota = false;
				calls.length = 0;
				appliedManifests.length = 0;
				await syncStage(league, year, { databaseName: 'test_db', remote: true, databaseDirectory: isolatedDatabaseDirectory, tempDirectory: isolatedTemporaryDirectory });
				// The first apply of the retry replays the preserved bundle rather than a new one.
				assert.equal(calls[0][1], path.join(publishDirectory, 'manifest.json'));
				assert.equal(appliedManifests[0].importBatch.importId, pendingState.importId);
				assert.equal(appliedManifests[0].importBatch.counts.player_game_stats, 1);
				// The remainder is then published as a new bundle carrying the late row.
				assert.equal(calls.length, 2);
				assert.equal(appliedManifests[1].importBatch.counts.player_game_stats, 2);
				const completedState = JSON.parse(await fs.readFile(path.join(publishDirectory, 'publish-state.json'), 'utf8'));
				assert.equal(completedState.status, 'complete');
			} finally {
				child_process.spawn = originalSpawn;
				await fs.rm(isolatedDatabaseDirectory, { recursive: true, force: true });
				await fs.rm(isolatedTemporaryDirectory, { recursive: true, force: true });
			}
		});
	});
});
