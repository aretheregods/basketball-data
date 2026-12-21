import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EuropeScraper } from '../src/scrapers/europe/europe.mjs';
import { transformEurope } from '../src/scrapers/europe/europe_transform.mjs';
import { loadStage } from '../src/stages/3-load.mjs';

const statLine = {
	min: '20:00', pts: 10, fgm: 4, fga: 8, fg3m: 1, fg3a: 3, ftm: 1, fta: 2,
	oreb: 1, dreb: 3, reb: 4, ast: 2, stl: 1, blk: 0, tov: 1, pf: 2,
};

test('Europe scraper exposes EuroCup schedule snapshots to extraction', async () => {
	const scraper = new EuropeScraper({ competitions: 'eurocup' });
	const engine = scraper.engines.eurocup;
	const snapshot = { complete: true, competitionId: 'eurocup', season: '2026', games: [{ identifier: 'U2026_1' }] };
	engine.getSeasonGameSlugs = async () => {
		engine.scheduleSnapshot = snapshot;
		return ['matchup-U2026_1'];
	};

	await scraper.getSeasonGameSlugs('2026');
	assert.equal(scraper.schedule, snapshot);
	assert.deepEqual(scraper.gameSlugs, ['matchup-U2026_1']);
});

test('EuroLeague transform filters shared Europe raw data and merges the official schedule catalog', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'euroleague-catalog-'));
	try {
		const rawDir = path.join(root, 'raw');
		await fs.mkdir(rawDir, { recursive: true });
		await fs.writeFile(path.join(rawDir, 'E2026_1.json'), JSON.stringify({
			gameId: 'E2026_1', competitionId: 'euroleague', seasonId: '2026', gameDate: '01/10/2026',
			homeTeam: { teamId: 'HOM', teamName: 'Old Home Sponsor', score: 72, players: [{ playerId: 'P1', playerName: 'Home Player', statistics: statLine }] },
			awayTeam: { teamId: 'AWY', teamName: 'Away Club', score: 68, players: [{ playerId: 'P2', playerName: 'Away Player', statistics: statLine }] },
		}));
		await fs.writeFile(path.join(rawDir, 'U2026_1.json'), JSON.stringify({
			gameId: 'U2026_1', competitionId: 'eurocup', seasonId: '2026', gameDate: '02/10/2026',
			homeTeam: { teamId: 'HOM', teamName: 'Old Home Sponsor', score: 80, players: [{ playerId: 'P1', playerName: 'Home Player', statistics: statLine }] },
			awayTeam: { teamId: 'AWY', teamName: 'Away Club', score: 70, players: [{ playerId: 'P2', playerName: 'Away Player', statistics: statLine }] },
		}));

		const transformed = await transformEurope(rawDir, '2026', {
			competitions: ['euroleague'],
			schedule: { games: [
				{
					identifier: 'E2026_1', season: { code: 'E2026', year: 2026, competitionCode: 'E' }, played: true,
					gameStatus: 'Confirmed', localDate: '2026-10-01T20:00:00', utcDate: '2026-10-01T18:00:00Z',
					local: { score: 72, club: { code: 'HOM', name: 'New Home Sponsor' } },
					road: { score: 68, club: { code: 'AWY', name: 'Away Club' } },
				},
				{
					identifier: 'E2026_2', season: { code: 'E2026', year: 2026, competitionCode: 'E' }, played: false,
					gameStatus: 'Confirmed', localDate: '2027-01-05T20:15:00', utcDate: '2027-01-05T18:15:00Z',
					local: { score: 0, club: { code: 'HOM', name: 'New Home Sponsor' } },
					road: { score: 0, club: { code: 'AWY', name: 'Away Club' } },
				},
			]},
		});

		assert.deepEqual([...new Set(transformed.europe_games.map(game => game.competition_id))], ['euroleague']);
		assert.equal(transformed.europe_games.length, 2);
		assert.deepEqual([...new Set(transformed.players.map(player => player.game_id))], ['E2026_1']);
		const final = transformed.europe_games.find(game => game.id === 'E2026_1');
		const scheduled = transformed.europe_games.find(game => game.id === 'E2026_2');
		assert.equal(final.game_state, 'final');
		assert.equal(final.game_date, '2026-10-01');
		assert.equal(final.scheduled_start, '2026-10-01T18:00:00Z');
		assert.equal(final.home_score, 72);
		assert.equal(final.home_team_id, 'old-home-sponsor');
		assert.equal(transformed.europe_teams.find(team => team.id === final.home_team_id).abbreviation, 'HOM');
		assert.equal(scheduled.game_state, 'scheduled');
		assert.equal(scheduled.home_score, null);
		assert.equal(scheduled.away_score, null);
		assert.equal(scheduled.season_id, '2026');
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('EuroCup schedule snapshots create an isolated catalog with official local and UTC times', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eurocup-catalog-'));
	try {
		const rawDir = path.join(root, 'raw');
		await fs.mkdir(rawDir, { recursive: true });
		await fs.writeFile(path.join(rawDir, 'U2026_1.json'), JSON.stringify({
			gameId: 'U2026_1', competitionId: 'eurocup', seasonId: '2026', gameDate: '01/10/2026',
			homeTeam: { teamId: 'HOM', teamName: 'Old EuroCup Home Name', score: 81, players: [{ playerId: 'P1', playerName: 'Home Player', statistics: statLine }] },
			awayTeam: { teamId: 'AWY', teamName: 'EuroCup Away', score: 77, players: [{ playerId: 'P2', playerName: 'Away Player', statistics: statLine }] },
		}));
		await fs.writeFile(path.join(rawDir, 'E2026_1.json'), JSON.stringify({
			gameId: 'E2026_1', competitionId: 'euroleague', seasonId: '2026', gameDate: '01/10/2026',
			homeTeam: { teamId: 'DUP', teamName: 'Other League Home', score: 65, players: [{ playerId: 'P1', playerName: 'Other Player', statistics: statLine }] },
			awayTeam: { teamId: 'OPP', teamName: 'Other League Away', score: 63, players: [{ playerId: 'P2', playerName: 'Other Opponent', statistics: statLine }] },
		}));
		const transformed = await transformEurope(rawDir, '2026', {
			competitions: ['eurocup'],
			schedules: [{ competitionId: 'eurocup', games: [
				{
					identifier: 'U2026_1', season: { code: 'U2026', year: 2026, competitionCode: 'U' }, played: true,
					gameStatus: 'Confirmed', phaseType: { code: 'RS' }, localDate: '2026-10-01T20:00:00', utcDate: '2026-10-01T18:00:00Z',
					local: { score: 81, club: { code: 'HOM', name: 'New EuroCup Home Name' } },
					road: { score: 77, club: { code: 'AWY', name: 'EuroCup Away' } },
				},
				{
					identifier: 'U2026_2', season: { code: 'U2026', year: 2026, competitionCode: 'U' }, played: false,
					gameStatus: 'Confirmed', phaseType: { code: 'RS' }, localDate: '2027-01-05T20:15:00', utcDate: '2027-01-05T19:15:00Z',
					local: { score: 0, club: { code: 'HOM', name: 'New EuroCup Home Name' } },
					road: { score: 0, club: { code: 'AWY', name: 'EuroCup Away' } },
				},
			]}],
		});

		assert.deepEqual([...new Set(transformed.europe_games.map(game => game.competition_id))], ['eurocup']);
		assert.equal(transformed.europe_games.length, 2);
		assert.equal(transformed.players.length, 4);
		const final = transformed.europe_games.find(game => game.id === 'U2026_1');
		const scheduled = transformed.europe_games.find(game => game.id === 'U2026_2');
		assert.equal(final.game_state, 'final');
		assert.equal(final.game_date, '2026-10-01');
		assert.equal(final.scheduled_start, '2026-10-01T18:00:00Z');
		assert.equal(final.home_score, 81);
		assert.equal(scheduled.game_state, 'scheduled');
		assert.equal(scheduled.home_score, null);
		assert.equal(transformed.europe_teams.find(team => team.id === scheduled.home_team_id).abbreviation, 'HOM');

		const databaseDirectory = path.join(root, 'sqlite');
		await loadStage('europe', '2026', transformed, { competitions: 'eurocup', databaseDirectory });
		assert.deepEqual(await fs.readdir(databaseDirectory), ['EUROCUP.sqlite']);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('EuroLeague schedule-only fixture keeps Besiktas on the stable archive team id', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'euroleague-sponsor-'));
	try {
		const rawDir = path.join(root, 'raw');
		await fs.mkdir(rawDir, { recursive: true });
		const transformed = await transformEurope(rawDir, '2026', {
			competitions: ['euroleague'],
			schedule: { games: [{
				identifier: 'E2026_2', season: { code: 'E2026', year: 2026, competitionCode: 'E' }, played: false,
				gameStatus: 'Confirmed', localDate: '2027-01-05T20:15:00', utcDate: '2027-01-05T18:15:00Z',
				local: { score: 0, club: { code: 'BES', name: 'Besiktas Fuzul Istanbul' } },
				road: { score: 0, club: { code: 'VIR', name: 'Virtus Bologna' } },
			}]},
		});
		const scheduled = transformed.europe_games.find(game => game.id === 'E2026_2');
		assert.equal(scheduled.game_state, 'scheduled');
		assert.equal(scheduled.home_team_id, 'besiktas-istanbul');
		assert.notEqual(scheduled.home_team_id, 'besiktas-fuzul-istanbul');
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
