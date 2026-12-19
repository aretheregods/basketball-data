import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { initDatabase, loadStage } from '../src/stages/3-load.mjs';
import { syncStage } from '../src/stages/4-sync.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ROOT = path.resolve(PROJECT_ROOT, '..');

/**
 * @description Builds one season's worth of WNBA fixtures for load tests.
 * @param {string} year - Season year.
 * @param {number} [pts] - Player points, to create changed content.
 * @returns {Record<string, any>} Transformed data.
 */
function wnbaData(year, pts = 20) {
	return {
		players: [{
			game_id: `game-${year}`, player_id: 1001, player_name: 'Angel Spur', normalized_name: 'Angel Spur',
			team_id: 10, team_abbreviation: 'SEA', team_city: 'Seattle', pts,
			season: year, league: 'wnba', synced: 0,
		}],
		teams: [{
			game_id: `game-${year}`, team_id: 10, team_name: 'Seattle Storm',
			pts: 85, season: year, league: 'wnba', synced: 0,
		}],
	};
}

/** @returns {{spawnMock: Function, manifests: any[], spawnCalls: any[]}} */
function captureSpawn() {
	const manifests = [];
	const spawnCalls = [];
	const original = child_process.spawn;
	const mock = (command, args) => {
		spawnCalls.push([...args]);
		if (typeof args[1] === 'string' && args[1].endsWith('manifest.json')) {
			manifests.push(JSON.parse(fsSync.readFileSync(args[1], 'utf8')));
		}
		const payload = {
			importId: manifests.at(-1)?.importBatch?.importId ?? 'fixture-import',
			status: 'complete',
			remainingChunks: 0,
			acceptedRows: 1,
			rejectedRows: 0,
			targetMode: args.includes('--remote') ? 'remote' : 'local',
		};
		return {
			stdout: { on: (event, callback) => { if (event === 'data') callback(Buffer.from(`${JSON.stringify(payload)}\n`)); } },
			stderr: { on: () => {} },
			on: (event, callback) => { if (event === 'close') callback(0); },
		};
	};
	return { original, mock, manifests, spawnCalls };
}

describe('change-aware load and sync', () => {
	it('a full reload preserves synced=1 for unchanged rows and marks changed rows pending', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'load-synced-'));
		try {
			const year = '1998';
			await loadStage('wnba', year, wnbaData(year), { databaseDirectory: directory });
			const db = await initDatabase('wnba', '', directory);
			try {
				db.prepare('UPDATE player_game_stats SET synced = 1 WHERE league = ? AND season = ?').run('wnba', year);
				db.prepare('UPDATE team_game_stats SET synced = 1 WHERE league = ? AND season = ?').run('wnba', year);
			} finally {
				db.close();
			}

			// Same content reloaded: nothing becomes pending.
			await loadStage('wnba', year, wnbaData(year), { databaseDirectory: directory });
			const afterSame = await initDatabase('wnba', '', directory);
			try {
				assert.equal(afterSame.prepare('SELECT synced FROM player_game_stats WHERE league=? AND season=?').get('wnba', year).synced, 1);
				assert.equal(afterSame.prepare('SELECT synced FROM team_game_stats WHERE league=? AND season=?').get('wnba', year).synced, 1);
			} finally {
				afterSame.close();
			}

			// Changed content reloaded: the changed row becomes pending.
			await loadStage('wnba', year, wnbaData(year, 25), { databaseDirectory: directory });
			const afterChange = await initDatabase('wnba', '', directory);
			try {
				const row = afterChange.prepare('SELECT pts, synced FROM player_game_stats WHERE league=? AND season=?').get('wnba', year);
				assert.equal(row.pts, 25);
				assert.equal(row.synced, 0);
			} finally {
				afterChange.close();
			}
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('unchanged sync and no-op fullRefresh perform no importer invocation', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-noop-'));
		const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-noop-temp-'));
		const { original, mock, spawnCalls } = captureSpawn();
		child_process.spawn = mock;
		try {
			const year = '1997';
			await loadStage('wnba', year, wnbaData(year), { databaseDirectory: directory });
			const db = await initDatabase('wnba', '', directory);
			try {
				db.prepare('UPDATE player_game_stats SET synced = 1 WHERE league = ? AND season = ?').run('wnba', year);
				db.prepare('UPDATE team_game_stats SET synced = 1 WHERE league = ? AND season = ?').run('wnba', year);
			} finally {
				db.close();
			}
			const emptyScheduleRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-empty-'));
			try {
				await syncStage('wnba', year, {
					databaseName: 'sports-data-wnba', remote: true, databaseDirectory: directory,
					tempDirectory: temporary, workspaceRoot: WORKSPACE_ROOT,
					scheduleRoot: emptyScheduleRoot, transformedRoot: emptyScheduleRoot,
				});
				assert.deepEqual(spawnCalls, [], 'unchanged league must not invoke the importer');
				await syncStage('wnba', year, {
					databaseName: 'sports-data-wnba', remote: true, fullRefresh: true,
					databaseDirectory: directory, tempDirectory: temporary, workspaceRoot: WORKSPACE_ROOT,
					scheduleRoot: emptyScheduleRoot, transformedRoot: emptyScheduleRoot,
				});
				assert.deepEqual(spawnCalls, [], 'fullRefresh with no pending changes must not republish');
			} finally {
				await fs.rm(emptyScheduleRoot, { recursive: true, force: true });
			}
		} finally {
			child_process.spawn = original;
			await fs.rm(directory, { recursive: true, force: true });
			await fs.rm(temporary, { recursive: true, force: true });
		}
	});

	it('publishes catalog and PBP once, then exports only the changed stat row', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-delta-'));
		const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-delta-temp-'));
		const emptyRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-delta-empty-'));
		const { original, mock, manifests, spawnCalls } = captureSpawn();
		child_process.spawn = mock;
		try {
			const year = '2026';
			const data = {
				players: [{
					game_id: 'g1', player_id: 'p1', player_name: 'Player One', normalized_name: 'playerone',
					team_id: 't1', team_abbreviation: 'T1', team_city: 'City', pts: 10,
					season: year, league: 'nba', synced: 0,
				}],
				teams: [
					{ game_id: 'g1', team_id: 't1', team_name: 'Team One', team_abbreviation: 'T1', pts: 80, season: year, league: 'nba', synced: 0 },
					{ game_id: 'g1', team_id: 't2', team_name: 'Team Two', team_abbreviation: 'T2', pts: 70, season: year, league: 'nba', synced: 0 },
				],
				games: [{
					id: 'g1', competition_id: 'nba', season_id: year, game_date: '2026-12-01',
					home_team_id: 't1', away_team_id: 't2', home_score: 80, away_score: 70,
					event_type: 'league_game', event_name: null, is_special_event: 0, game_state: 'final',
				}],
			};
			await loadStage('nba', year, data, { databaseDirectory: directory });
			const db = await initDatabase('nba', '', directory);
			try {
				db.prepare(`INSERT INTO game_play_by_play (
					event_id, game_id, competition_id, period, clock, seconds_remaining, game_seconds_remaining,
					event_type, sub_type, team_id, player_id, secondary_player_id, description,
					home_score, away_score, loc_x, loc_y, shot_distance, is_scoring_play
				) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
					'e1', 'g1', 'nba', 1, '10:00', 600, 2400, 'game_start', null, null, null, null, 'start',
					0, 0, null, null, null, 0,
				);
			} finally {
				db.close();
			}

			const options = {
				databaseName: 'sports-data-nba', remote: true, databaseDirectory: directory,
				tempDirectory: temporary, workspaceRoot: WORKSPACE_ROOT,
				scheduleRoot: emptyRoot, transformedRoot: emptyRoot,
			};
			// Use the registered service's actual table shape: the test database needs the
			// games/teams/competitions catalog rows the loader wrote.
			await syncStage('nba', year, options);
			assert.equal(spawnCalls.length, 1);
			const firstTypes = new Set(manifests[0].importBatch.chunks.map((chunk) => chunk.recordType));
			assert.ok(firstTypes.has('games'), 'first publish includes the schedule catalog');
			assert.ok(firstTypes.has('player_game_stats'), 'first publish includes stats');
			assert.ok(firstTypes.has('historical_pbp_archives'), 'first publish includes PBP');
			assert.equal(manifests[0].importBatch.counts.player_game_stats, 1);

			// Add one new pending player stat row; catalog and PBP did not change.
			const db2 = await initDatabase('nba', '', directory);
			try {
				const synced = db2.prepare('SELECT player_id, synced FROM player_game_stats WHERE league=? AND season=?').all('nba', year);
				assert.ok(synced.every((row) => row.synced === 1), 'published stat rows are marked synced');
				db2.prepare(`INSERT INTO player_game_stats (
					game_id, team_id, player_id, player_name, normalized_name, pts, season, league, synced
				) VALUES (?,?,?,?,?,?,?,?,0)`).run('g1', 't1', 'p2', 'Player Two', 'playertwo', 4, year, 'nba');
			} finally {
				db2.close();
			}

			await syncStage('nba', year, options);
			assert.equal(spawnCalls.length, 2);
			const secondTypes = new Set(manifests[1].importBatch.chunks.map((chunk) => chunk.recordType));
			assert.equal(secondTypes.has('games'), false, 'unchanged catalog is omitted');
			assert.equal(secondTypes.has('historical_pbp_archives'), false, 'unchanged PBP is omitted');
			assert.equal(secondTypes.has('historical_pbp_periods'), false, 'unchanged PBP periods are omitted');
			assert.deepEqual([...secondTypes], ['player_game_stats']);
			assert.equal(manifests[1].importBatch.counts.player_game_stats, 1, 'only the delta row is exported');
		} finally {
			child_process.spawn = original;
			await fs.rm(directory, { recursive: true, force: true });
			await fs.rm(temporary, { recursive: true, force: true });
			await fs.rm(emptyRoot, { recursive: true, force: true });
		}
	});
});
