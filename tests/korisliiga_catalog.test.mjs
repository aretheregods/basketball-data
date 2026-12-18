import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { transformEurope } from '../src/scrapers/europe/europe_transform.mjs';

test('Korisliiga transform reconciles reordered box scores and excludes incomplete schedule placeholders', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'korisliiga-catalog-'));
	const rawDir = path.join(root, 'raw');
	await fs.mkdir(rawDir, { recursive: true });
	try {
		await fs.writeFile(path.join(rawDir, 'F2026_final-game.json'), JSON.stringify({
			gameId: 'F2026_final-game', competitionId: 'korisliiga', seasonId: '2026', gameDate: '2026-10-02',
			homeTeam: {
				teamId: 'BISO', teamName: 'Bisons Loimaa', score: 64,
				players: [{ playerId: 'bisons-player', playerName: 'Away Player', statistics: { min: '30:00', pts: 64 } }],
			},
			awayTeam: {
				teamId: 'KTP-', teamName: 'KTP-Basket', score: 87,
				players: [{ playerId: 'ktp-player', playerName: 'Home Player', statistics: { min: '30:00', pts: 87 } }],
			},
		}));
		await fs.writeFile(path.join(rawDir, 'F2026-name-variants.json'), JSON.stringify({
			gameId: 'F2026_name-variants', competitionId: 'korisliiga', seasonId: '2026', gameDate: '2026-10-04',
			homeTeam: {
				teamId: 'TAMP', teamName: 'Tampereen Pyrint', score: 78,
				players: [{ playerId: 'tampere-player', playerName: 'Pyrint Player', statistics: { min: '30:00', pts: 78 } }],
			},
			awayTeam: {
				teamId: 'KIPI', teamName: 'Kipina Basket', score: 72,
				players: [{ playerId: 'kipina-player', playerName: 'Kipina Player', statistics: { min: '30:00', pts: 72 } }],
			},
		}));
		const schedule = {
			competitionId: 'korisliiga', season: '2026',
			teams: [
				{ public_id: 'ktp-id', name_en: 'KTP-Basket', code3_en: 'KTP' },
				{ public_id: 'bisons-id', name_en: 'Bisons Loimaa', code3_en: 'BIS' },
				{ public_id: 'tampere-source', name_en: 'Tampereen Pyrintö', name_fi: 'Tampereen Pyrintö', city_en: 'Tampere', code3_en: 'TPY' },
				{ public_id: 'kipina-source', name_en: 'Kipinä Basket', name_fi: 'Kipinä Basket', city_en: 'Äänekoski', code3_en: 'KIP' },
			],
			games: [
				{
					game_public_id: 'final-game', status: 'CONFIRMED', score_a: 87, score_b: 64,
					team_a_public_id: 'ktp-id', team_a_name_en: 'KTP-Basket',
					team_b_public_id: 'bisons-id', team_b_name_en: 'Bisons Loimaa',
					time: '2026-10-01T21:30:00Z',
				},
				{
					game_public_id: 'scheduled-game', status: 'SCHEDULED', score_a: null, score_b: null,
					team_a_public_id: 'ktp-id', team_a_name_en: 'KTP-Basket',
					team_b_public_id: 'bisons-id', team_b_name_en: 'Bisons Loimaa',
					time: null,
				},
				{
					game_public_id: 'name-variants', status: 'CONFIRMED', score_a: 78, score_b: 72,
					team_a_public_id: 'tampere-source', team_a_name_en: 'Tampereen Pyrintö',
					team_b_public_id: 'kipina-source', team_b_name_en: 'Kipinä Basket',
					arena_city_en: 'Neutral City', arena_name_en: 'Neutral Arena',
					time: '2026-10-03T16:00:00Z',
				},
			],
		};

		const result = await transformEurope(rawDir, '2026', { competitions: ['korisliiga'], schedule });
		const completed = result.europe_games.find(game => game.id === 'F2026_final-game');
		assert.ok(completed);
		assert.equal(completed.home_score, 87);
		assert.equal(completed.away_score, 64);
		assert.equal(completed.game_date, '2026-10-02');
		const variants = result.europe_games.find(game => game.id === 'F2026_name-variants');
		assert.ok(variants);
		assert.equal(variants.home_team_id, 'tampereen-pyrinto');
		assert.equal(variants.away_team_id, 'kipina-basket');
		assert.ok(result.teams.some(row => row.game_id === variants.id && row.team_id === variants.home_team_id && row.pts === 78));
		assert.ok(result.teams.some(row => row.game_id === variants.id && row.team_id === variants.away_team_id && row.pts === 72));
		assert.equal(result.europe_teams.find(team => team.id === variants.home_team_id)?.abbreviation, 'TPY');
		assert.equal(result.players.find(player => player.player_name === 'Pyrint Player')?.team_id, variants.home_team_id);
		assert.equal(result.players.find(player => player.player_name === 'Kipina Player')?.team_id, variants.away_team_id);
		assert.equal(completed.home_team_id, 'ktp-basket');
		assert.equal(completed.away_team_id, 'bisons-loimaa');
		assert.ok(result.teams.some(row => row.team_id === 'ktp-basket' && row.pts === 87));
		assert.ok(result.teams.some(row => row.team_id === 'bisons-loimaa' && row.pts === 64));
		assert.equal(result.europe_games.some(game => game.id === 'F2026_scheduled-game'), false);
		assert.equal(result.europe_teams.find(team => team.id === 'ktp-basket')?.abbreviation, 'KTP');
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('Korisliiga transform promotes completed historical fixtures and drops stale placeholders', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'korisliiga-repairs-'));
	const rawDir = path.join(root, 'raw');
	await fs.mkdir(rawDir, { recursive: true });
	try {
		await fs.writeFile(path.join(rawDir, 'F2021_completed.json'), JSON.stringify({
			gameId: 'F2021_completed', competitionId: 'korisliiga', seasonId: '2021', gameDate: '2022-01-02',
			homeTeam: { teamId: 'HOM', teamName: 'Home Club', score: 82, players: [{ playerId: 'h', playerName: 'Home Player', statistics: { min: '30:00', pts: 82 } }] },
			awayTeam: { teamId: 'AWA', teamName: 'Away Club', score: 77, players: [{ playerId: 'a', playerName: 'Away Player', statistics: { min: '30:00', pts: 77 } }] },
		}));
		const schedule = { competitionId: 'korisliiga', season: '2021', teams: [
			{ public_id: 'home-id', name_en: 'Home Club', code3_en: 'HOM' },
			{ public_id: 'away-id', name_en: 'Away Club', code3_en: 'AWA' },
		], games: [
			{ game_public_id: 'completed', team_a_public_id: 'home-id', team_a_name_en: 'Home Club', team_b_public_id: 'away-id', team_b_name_en: 'Away Club', score_a: 82, score_b: 77, time: '2022-01-02T16:00:00Z' },
			{ game_public_id: 'forfeit', team_a_public_id: 'home-id', team_a_name_en: 'Home Club', team_b_public_id: 'away-id', team_b_name_en: 'Away Club', score_a: 0, score_b: 40, time: '2022-01-03T16:00:00Z' },
			{ game_public_id: 'placeholder', team_a_public_id: 'home-id', team_a_name_en: 'Home Club', team_b_public_id: 'away-id', team_b_name_en: 'Away Club', score_a: null, score_b: null, status: 'SCHEDULED', time: '2022-01-04T16:00:00Z' },
			{ game_public_id: 'later-final', team_a_public_id: 'home-id', team_a_name_en: 'Home Club', team_b_public_id: 'away-id', team_b_name_en: 'Away Club', score_a: 90, score_b: 80, status: 'CONFIRMED', time: '2022-01-10T16:00:00Z' },
		] };
		const result = await transformEurope(rawDir, '2021', { competitions: ['korisliiga'], schedule });
		assert.equal(result.europe_games.find(game => game.id === 'F2021_completed').game_state, 'final');
		assert.equal(result.europe_games.find(game => game.id === 'F2021_completed').home_score, 82);
		assert.equal(result.europe_games.find(game => game.id === 'F2021_forfeit').game_state, 'forfeit');
		assert.equal(result.europe_games.find(game => game.id === 'F2021_forfeit').away_score, 40);
		assert.equal(result.europe_games.some(game => game.id === 'F2021_placeholder'), false);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('Korisliiga schedule promotes only explicitly PBP-verified scores when status is missing', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'korisliiga-verified-final-'));
	const rawDir = path.join(root, 'raw');
	await fs.mkdir(rawDir, { recursive: true });
	try {
		const schedule = { competitionId: 'korisliiga', season: '2026', teams: [
			{ public_id: 'home-id', name_en: 'Home Club', code3_en: 'HOM' },
			{ public_id: 'away-id', name_en: 'Away Club', code3_en: 'AWA' },
		], games: [
			{ game_public_id: 'verified', team_a_public_id: 'home-id', team_a_name_en: 'Home Club', team_b_public_id: 'away-id', team_b_name_en: 'Away Club', score_a: 82, score_b: 77, time: '2026-10-02T16:00:00Z' },
			{ game_public_id: 'unverified', team_a_public_id: 'home-id', team_a_name_en: 'Home Club', team_b_public_id: 'away-id', team_b_name_en: 'Away Club', score_a: 82, score_b: 77, time: '2026-10-03T16:00:00Z' },
		] };
		const result = await transformEurope(rawDir, '2026', { competitions: ['korisliiga'], schedule, verifiedFinalGameIds: ['F2026_verified'] });
		assert.equal(result.europe_games.find(game => game.id === 'F2026_verified').game_state, 'final');
		assert.equal(result.europe_games.find(game => game.id === 'F2026_unverified').game_state, 'scheduled');
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
