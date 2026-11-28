import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { transformEurope } from '../src/scrapers/europe/europe_transform.mjs';
import { BnxtScraper } from '../src/scrapers/europe/BnxtScraper.mjs';
import { mapBnxtFibaBoxScore } from '../src/scrapers/europe/harvesters/BnxtFibaLiveStats.mjs';

test('BNXT Sportpress mapping preserves missing inputs while keeping observed zeroes', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bnxt-provider-null-'));
	try {
		const scraper = new BnxtScraper();
		const basePlayer = {
			player: { id: 1, first_name: 'Example', last_name: 'Player' }, minute: 10,
			two_point_made: 1, two_point_all: 2, three_point_made: 0, three_point_all: 1,
			free_throw_made: 0, free_throw_all: 0, offensive_rebound: 0, defensive_rebound: 1,
			total_rebound: 1, assist: 0, steal: 0, block: 0, turnover: 0, foul: 0, points: 2, plusminus: 0,
		};
		const result = await scraper.parseBnxtPayload([
			{ is_home: true, team: { id: 1, name: 'Home Team', short_name: 'HOM' }, players: [{ ...basePlayer, minute: undefined, three_point_made: undefined }] },
			{ is_home: false, team: { id: 2, name: 'Away Team', short_name: 'AWY' }, players: [{ ...basePlayer, player: { ...basePlayer.player, id: 2 } }] },
		], { competitors: [{ side: 1, finalScore: 2 }, { side: 2, finalScore: 2 }] }, 'N2027_fixture', 'bnxt', '2027', path.join(root, 'cache.json'));
		const homePlayer = result.homeTeam.players[0];
		assert.equal(homePlayer.statistics.fg3m, null, 'missing three-point makes remain unavailable');
		assert.equal(homePlayer.statistics.fg3a, 1);
		assert.equal(homePlayer.statistics.fgm, null, 'combined field goals cannot be partial');
		assert.equal(homePlayer.statistics.min, null, 'missing minutes are not presented as observed zero minutes');
		assert.equal(homePlayer.statistics.ftm, 0, 'observed zero remains zero');
		assert.equal(result.homeTeam.statistics.fgm, null, 'team sums remain unavailable when a player input is missing');
		assert.equal(result.homeTeam.score, 2);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('BNXT FIBA fallback mapping retains nullable box-score fields', () => {
	const player = {
		internationalFirstName: 'Example', internationalFamilyName: 'Player',
		sPoints: 2, sFieldGoalsMade: 1, sFieldGoalsAttempted: 2,
		sThreePointersMade: 0, sThreePointersAttempted: 0,
		sFreeThrowsMade: 0, sFreeThrowsAttempted: 0, sReboundsOffensive: 0,
		sReboundsDefensive: 1, sReboundsTotal: 1, sAssists: 0, sSteals: 0,
		sBlocks: 0, sTurnovers: 0, sFoulsPersonal: 0, sPlusMinusPoints: 0,
	};
	const team = { nameInternational: 'Home Team', full_score: 2, pl: { '1': { ...player, sThreePointersMade: undefined } } };
	const result = mapBnxtFibaBoxScore({ tm: { '1': team, '2': { ...team, nameInternational: 'Away Team' } } }, {
		gameId: 'N2027_fiba_fixture', competitionId: 'bnxt', seasonYear: '2027', matchId: 'fixture',
	});
	assert.ok(result);
	assert.equal(result.homeTeam.players[0].statistics.fg3m, null);
	assert.equal(result.homeTeam.players[0].statistics.ftm, 0);
	assert.equal(result.homeTeam.statistics.fgm, null);
});

test('BNXT shared European transform keeps missing player counts null and avoids partial aggregates', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bnxt-transform-null-'));
	const rawDirectory = path.join(root, 'raw');
	await fs.mkdir(rawDirectory, { recursive: true });
	const complete = {
		min: '20:00', pts: 2, fgm: 1, fga: 2, fg3m: 0, fg3a: 0, ftm: 0, fta: 0,
		oreb: 0, dreb: 1, reb: 1, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0, plus_minus: 1,
	};
	try {
		await fs.writeFile(path.join(rawDirectory, 'N2027_fixture.json'), JSON.stringify({
			gameId: 'N2027_fixture', competitionId: 'bnxt', seasonId: '2027', gameDate: '2026-11-01',
			homeTeam: {
				teamId: 'HOM', teamName: 'Home Team', score: 5,
				players: [
					{ playerId: 'h1', playerName: 'Home One', statistics: complete },
					{ playerId: 'h2', playerName: 'Home Two', statistics: { ...complete, pts: undefined, fg3m: undefined, fga: 3, fg3a: 1 } },
				],
			},
			awayTeam: { teamId: 'AWY', teamName: 'Away Team', score: 4, players: [{ playerId: 'a1', playerName: 'Away One', statistics: complete }] },
		}));
		const result = await transformEurope(rawDirectory, '2027', { competitions: ['bnxt'] });
		const homeTeam = result.teams.find(row => row.team_name === 'Home Team');
		const missingPlayer = result.players.find(row => row.player_name === 'Home Two');
		assert.ok(homeTeam && missingPlayer);
		assert.equal(missingPlayer.pts, null);
		assert.equal(missingPlayer.fg3m, null);
		assert.equal(missingPlayer.efg_pct, null);
		assert.equal(homeTeam.fgm, 2);
		assert.equal(homeTeam.fga, 5);
		assert.equal(homeTeam.fg3m, null);
		assert.equal(homeTeam.pts, 5, 'official team score remains independently available');
		assert.equal(result.players.some(row => row.team_id === homeTeam.team_id && row.player_name === 'Team/Bench'), false,
			'incomplete player points must not fabricate a reconciliation line');
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
