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
		const schedule = {
			competitionId: 'korisliiga', season: '2026',
			teams: [
				{ public_id: 'ktp-id', name_en: 'KTP-Basket', code3_en: 'KTP' },
				{ public_id: 'bisons-id', name_en: 'Bisons Loimaa', code3_en: 'BIS' },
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
			],
		};

		const result = await transformEurope(rawDir, '2026', { competitions: ['korisliiga'], schedule });
		const completed = result.europe_games.find(game => game.id === 'F2026_final-game');
		assert.ok(completed);
		assert.equal(completed.home_score, 87);
		assert.equal(completed.away_score, 64);
		assert.equal(completed.game_date, '2026-10-02');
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
