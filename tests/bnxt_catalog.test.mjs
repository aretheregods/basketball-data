import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { transformEurope } from '../src/scrapers/europe/europe_transform.mjs';
import { initDatabase, loadStage } from '../src/stages/3-load.mjs';

const statLine = {
	min: '20:00', pts: 10, fgm: 4, fga: 8, fg3m: 1, fg3a: 3, ftm: 1, fta: 2,
	oreb: 1, dreb: 3, reb: 4, ast: 2, stl: 1, blk: 0, tov: 1, pf: 2,
};

test('BNXT portal snapshot merges schedule-only games without importing placeholder scores or leaking league rows', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bnxt-catalog-'));
	try {
		const rawDir = path.join(root, 'raw');
		await fs.mkdir(rawDir, { recursive: true });
		await fs.writeFile(path.join(rawDir, 'N2027_11271.json'), JSON.stringify({
			gameId: 'N2027_11271', competitionId: 'bnxt', seasonId: '2027', gameDate: '2026-10-02',
			homeTeam: { teamId: 'KOR', teamName: 'House of Talents Spurs Kortrijk', score: 76, players: [{ playerId: 'P1', playerName: 'Home Player', statistics: statLine }] },
			awayTeam: { teamId: 'GRO', teamName: 'Donar Groningen', score: 85, players: [{ playerId: 'P2', playerName: 'Away Player', statistics: statLine }] },
		}));

		const result = await transformEurope(rawDir, '2027', {
			competitions: ['bnxt'],
			schedules: [{ competitionId: 'bnxt', season: '2027', seasonCode: 'N2027', games: [
				{
					external_id: 11271, date: '2026-10-02', time: '20:00', played_at_ts: 1790964000000,
					competition: 'BNXT League', status: 'completed', home_team: 'House of Talents Spurs Kortrijk', away_team: 'Donar Groningen',
					home_score: 76, away_score: 85, home_team_id: 7, away_team_id: 3,
				},
				{
					external_id: 11400, date: '2027-01-15', time: '20:00', played_at_ts: 1790017200000,
					competition: 'BNXT League', status: 'upcoming', home_team: 'House of Talents Spurs Kortrijk', away_team: 'Donar Groningen',
					home_score: 0, away_score: 0, home_team_id: 7, away_team_id: 3,
				},
				{
					external_id: 11300, date: '2026-09-26', time: '20:30', played_at_ts: 1790447400000,
					competition: 'BNXT Supercup', status: 'completed', home_team: 'Landstede Hammers', away_team: 'Windrose Giants Antwerp',
					home_score: 76, away_score: 83, home_team_id: 15, away_team_id: 1,
				},
				]}],
		});

		assert.deepEqual([...new Set(result.europe_games.map(game => game.competition_id))], ['bnxt']);
		assert.equal(result.europe_games.length, 3);
		assert.equal(result.players.length, 4);
		const completed = result.europe_games.find(game => game.id === 'N2027_11271');
		const upcoming = result.europe_games.find(game => game.id === 'N2027_11400');
		const supercup = result.europe_games.find(game => game.id === 'N2027_11300');
		assert.equal(completed.game_state, 'final');
		assert.equal(completed.home_score, 76);
		assert.equal(completed.scheduled_start, '2026-10-02T18:00:00.000Z');
		assert.equal(completed.home_team_id, 'house-of-talents-spurs-kortrijk');
		assert.equal(result.europe_teams.find(team => team.id === completed.home_team_id).abbreviation, 'KOR');
		assert.equal(upcoming.game_state, 'scheduled');
		assert.equal(upcoming.home_score, null);
		assert.equal(upcoming.away_score, null);
		assert.equal(supercup.event_type, 'special_event');
		assert.equal(supercup.event_name, 'BNXT Supercup');
		assert.equal(supercup.is_special_event, 1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('BNXT box-score result replaces a completed portal fixture placeholder score', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bnxt-result-correction-'));
	try {
		const rawDir = path.join(root, 'raw');
		await fs.mkdir(rawDir, { recursive: true });
		await fs.writeFile(path.join(rawDir, 'N2027_11395.json'), JSON.stringify({
			gameId: 'N2027_11395', competitionId: 'bnxt', seasonId: '2027', gameDate: '2026-11-21',
			homeTeam: { teamId: 'MEC', teamName: 'Kangoeroes Basket Mechelen', score: 84, players: [{ playerId: 'M1', playerName: 'Home Player', statistics: statLine }] },
			awayTeam: { teamId: 'LEI', teamName: 'Zorg en Zekerheid Leiden', score: 89, players: [{ playerId: 'L1', playerName: 'Away Player', statistics: statLine }] },
		}));

		const result = await transformEurope(rawDir, '2027', {
			competitions: ['bnxt'],
			schedules: [{ competitionId: 'bnxt', season: '2027', games: [{
				external_id: 11395, date: '2026-11-21', time: '20:30', competition: 'BNXT League', status: 'completed',
				home_team: 'Kangoeroes Basket Mechelen', away_team: 'Zorg en Zekerheid Leiden', home_team_id: 6, away_team_id: 10,
				home_score: 0, away_score: 0,
			}] }],
		});

		assert.equal(result.europe_games.length, 1);
		assert.equal(result.europe_games[0].game_state, 'final');
		assert.equal(result.europe_games[0].home_score, 84);
		assert.equal(result.europe_games[0].away_score, 89);
		assert.deepEqual(result.teams.filter(row => row.game_id === 'N2027_11395').map(row => row.pts).sort((a, b) => a - b), [84, 89]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('BNXT box-score-only history keeps lifecycle unknown instead of inventing scheduled state', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bnxt-unknown-state-'));
	try {
		const rawDir = path.join(root, 'raw');
		await fs.mkdir(rawDir, { recursive: true });
		await fs.writeFile(path.join(rawDir, 'N2026_11185.json'), JSON.stringify({
			gameId: 'N2026_11185', competitionId: 'bnxt', seasonId: '2026', gameDate: '2026-04-28',
			homeTeam: { teamId: 'ANT', teamName: 'Antwerp Giants', score: 99, players: [{ playerId: 'A1', playerName: 'Home Player', statistics: statLine }] },
			awayTeam: { teamId: 'SPI', teamName: 'Spirou Basket', score: 65, players: [{ playerId: 'S1', playerName: 'Away Player', statistics: statLine }] },
		}));

		const result = await transformEurope(rawDir, '2026', { competitions: ['bnxt'] });
		assert.equal(result.europe_games.length, 1);
		assert.equal(result.europe_games[0].game_state, 'unknown');
		assert.equal(result.europe_games[0].home_score, 99);
		assert.equal(result.europe_games[0].away_score, 65);

		const databaseDirectory = path.join(root, 'sql');
		await loadStage('europe', '2026', result, { databaseDirectory });
		const db = await initDatabase('europe', 'bnxt', databaseDirectory);
		try {
			const loaded = db.prepare('SELECT game_state FROM games WHERE id = ?').get('N2026_11185');
			assert.equal(loaded.game_state, 'unknown');
		} finally {
			db.close();
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
