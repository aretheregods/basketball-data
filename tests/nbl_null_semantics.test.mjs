import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { transformStage } from '../src/stages/2-transform.mjs';

test('NBL transform keeps missing player counts null and does not poison valid zero or team totals', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nbl-null-stat-transform-'));
	const originalCwd = process.cwd();
	const gameId = 'O2026_null-fixture';
	const completeLine = {
		min: '20:00', pts: 2, fgm: 1, fga: 3, fg3m: 0, fg3a: 0, ftm: 0, fta: 0,
		oreb: 0, dreb: 1, reb: 1, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0, plus_minus: 1,
	};
	try {
		const rawDirectory = path.join(root, 'data/raw/nbl/2026');
		await fs.mkdir(rawDirectory, { recursive: true });
		await fs.writeFile(path.join(rawDirectory, `${gameId}.json`), JSON.stringify({
			gameId, gameDate: '2026-10-01',
			homeTeam: {
				teamId: 'home-source', teamName: 'Home Team', score: 5,
				players: [
					{ playerId: 'p1', playerName: 'Player One', statistics: completeLine },
					{ playerId: 'p2', playerName: 'Player Two', statistics: { ...completeLine, pts: 3, fgm: 1, fga: 2, fg3a: 1, plus_minus: -1, fg3m: undefined } },
				],
			},
			awayTeam: {
				teamId: 'away-source', teamName: 'Away Team', score: 4,
				players: [{ playerId: 'p3', playerName: 'Player Three', statistics: completeLine }],
			},
		}));
		process.chdir(root);
		const result = await transformStage('nbl', '2026', {
			outputDirectory: path.join(root, 'data/transformed'),
			schedule: { data: [{
				id: 'null-fixture', match_type: 'regular', match_status: 'complete',
				start_time_datetime: '2026-10-01T19:00:00',
				home_team: { id: 'home-source', name: 'Home Team', team_code: 'HOM' },
				away_team: { id: 'away-source', name: 'Away Team', team_code: 'AWY' },
			}] },
		});
		const homeStats = result.teams.find((row) => row.team_name === 'Home Team');
		const playerOne = result.players.find((row) => row.player_id === 'p1');
		const playerTwo = result.players.find((row) => row.player_id === 'p2');
		assert.ok(homeStats && playerOne && playerTwo);
		assert.equal(playerOne.fg3m, 0, 'observed zero remains zero');
		assert.equal(playerTwo.fg3m, null, 'absent 3PM remains unavailable');
		assert.equal(playerTwo.efg_pct, null, 'eFG is unavailable without 3PM');
		assert.equal(homeStats.fgm, 2, 'complete team counts are aggregated');
		assert.equal(homeStats.fga, 5);
		assert.equal(homeStats.fg3a, 1);
		assert.equal(homeStats.fg3m, null, 'team aggregation cannot turn an incomplete sum into a partial total');
		assert.equal(homeStats.efg_pct, null);
		assert.equal(homeStats.pts, 5, 'the provider team score remains independently available');
	} finally {
		process.chdir(originalCwd);
		await fs.rm(root, { recursive: true, force: true });
	}
});
