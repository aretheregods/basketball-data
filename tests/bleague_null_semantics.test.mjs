import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { transformBLeague } from '../src/scrapers/bleague/bleague_transform.mjs';

test('B.League preserves observed zeroes and keeps missing box-score values unavailable', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bleague-null-stat-transform-'));
	const rawDirectory = path.join(root, 'raw');
	await fs.mkdir(rawDirectory, { recursive: true });
	const baseLine = {
		min: '20:00', pts: 2, fgm: 1, fga: 3, fg3m: 0, fg3a: 0, ftm: 0, fta: 0,
		oreb: 0, dreb: 1, reb: 1, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0, plus_minus: 1,
	};
	try {
		await fs.writeFile(path.join(rawDirectory, 'fixture.json'), JSON.stringify({
			gameId: 'BLEAGUE2026_null_fixture', season: '2026', gameDate: '2026-10-01',
			homeTeam: {
				teamId: 'home-source', teamName: 'Home Team', score: 5,
				players: [
					{ playerId: 'p1', playerName: 'Player One', statistics: baseLine },
					{ playerId: 'p2', playerName: 'Player Two', statistics: { ...baseLine, pts: undefined, fgm: 1, fga: 2, fg3m: undefined, fg3a: 1 } },
				],
			},
			awayTeam: {
				teamId: 'away-source', teamName: 'Away Team', score: 4,
				players: [{ playerId: 'p3', playerName: 'Player Three', statistics: baseLine }],
			},
		}));

		const result = await transformBLeague(rawDirectory, '2026');
		const home = result.teams.find((row) => row.team_name === 'Home Team');
		const p1 = result.players.find((row) => row.player_id === 'p1');
		const p2 = result.players.find((row) => row.player_id === 'p2');
		assert.ok(home && p1 && p2);
		assert.equal(p1.fg3m, 0, 'an observed zero remains zero');
		assert.equal(p2.pts, null, 'missing player points are not coerced to zero');
		assert.equal(p2.fg3m, null);
		assert.equal(p2.efg_pct, null, 'derived rates require all source inputs');
		assert.equal(home.fgm, 2);
		assert.equal(home.fga, 5);
		assert.equal(home.fg3m, null, 'incomplete player stats cannot produce a partial team sum');
		assert.equal(home.fg3_pct, null);
		assert.equal(home.pts, 5, 'official team score remains independently known');
		assert.equal(result.players.some((row) => row.team_id === home.team_id && row.player_name === 'Team/Bench'), false,
			'incomplete player points must not create a fabricated reconciliation row');
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
