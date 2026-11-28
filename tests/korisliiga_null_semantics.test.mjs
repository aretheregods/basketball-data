import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KorisliigaScraper } from '../src/scrapers/europe/KorisliigaScraper.mjs';
import { transformEurope } from '../src/scrapers/europe/europe_transform.mjs';

test('Korisliiga provider mapping preserves missing values and valid zeroes', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'korisliiga-provider-null-'));
	try {
		const scraper = new KorisliigaScraper();
		const complete = {
			pena_id: 'p:person:1', first_name: 'Example', last_name: 'Player', minutes: 20, seconds: 0,
			points: 2, s_2m: 1, s_2a: 2, s_3m: 0, s_3a: 0, ftm: 0, fta: 0,
			ro: 0, rd: 1, rt: 1, ass: 0, st: 0, bl_fv: 0, turnovers: 0, pf_cm: 0, plus_minus: 1,
		};
		const result = await scraper.parseKorisliigaPayload({ teams: [
			{ team_public_id: 'team-a', team_name_en: 'Home Team', players: [
				{ ...complete },
				{ ...complete, pena_id: 'p:person:2', points: undefined, fgm: undefined, s_2m: 1, s_3m: undefined },
			] },
			{ team_public_id: 'team-b', team_name_en: 'Away Team', players: [{ ...complete, pena_id: 'p:person:3' }] },
		] }, [], {
			team_a_public_id: 'team-a', team_b_public_id: 'team-b', score_a: 5, score_b: 4, time: '2026-10-01T16:00:00Z',
		}, 'F2026_fixture', 'korisliiga', '2026', path.join(root, 'cache.json'));
		const missingThree = result.homeTeam.players[0];
		const missingPoints = result.homeTeam.players[1];
		assert.equal(missingThree.statistics.fg3m, 0, 'observed zero remains zero');
		assert.equal(missingThree.statistics.fgm, 1);
		assert.equal(missingPoints.statistics.pts, null);
		assert.equal(missingPoints.statistics.fgm, null, 'field goals cannot be summed from an incomplete 2P/3P pair');
		assert.equal(result.homeTeam.statistics.fgm, null, 'team sums must not use partial player values');
		assert.equal(result.homeTeam.statistics.ftm, 0, 'observed zero team counts remain zero');
		assert.equal(result.homeTeam.score, 5, 'official schedule score remains available');
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('Korisliiga team totals preserve provider-only team rebounds and turnovers', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'korisliiga-team-totals-'));
	try {
		const scraper = new KorisliigaScraper();
		const player = {
			pena_id: 'p:person:1', first_name: 'Example', last_name: 'Player', minutes: 20, seconds: 0,
			points: 2, s_2m: 1, s_2a: 2, s_3m: 0, s_3a: 0, fgm: 1, fga: 2,
			ftm: 0, fta: 0, ro: 1, rd: 2, rt: 3, ass: 0, st: 0, bl_fv: 0,
			turnovers: 1, pf_cm: 0, plus_minus: 1,
		};
		const box = { teams: [
			{ team_public_id: 'team-a', team_name_en: 'Home Team', players: [player] },
			{ team_public_id: 'team-b', team_name_en: 'Away Team', players: [{ ...player, pena_id: 'p:person:2' }] },
		] };
		const totals = [
			{ team_public_id: 'team-a', points_for: 2, fgm: 1, fga: 2, s_3m: 0, s_3a: 0, ftm: 0, fta: 0,
				ro: 2, rd: 4, rt: 6, ass: 0, st: 0, bl_fv: 0, turnovers: 3, pf_cm: 0 },
			{ team_public_id: 'team-b', points_for: 2, fgm: 1, fga: 2, s_3m: 0, s_3a: 0, ftm: 0, fta: 0,
				ro: 1, rd: 2, rt: 3, ass: 0, st: 0, bl_fv: 0, turnovers: 1, pf_cm: 0 },
		];
		const result = await scraper.parseKorisliigaPayload(box, totals, {
			team_a_public_id: 'team-a', team_b_public_id: 'team-b', score_a: 2, score_b: 2,
			time: '2026-10-01T16:00:00Z',
		}, 'F2026_fixture', 'korisliiga', '2026', path.join(root, 'mapped.json'));
		assert.equal(result.homeTeam.statistics.oreb, 2, 'team box includes a team offensive rebound absent from player lines');
		assert.equal(result.homeTeam.statistics.dreb, 4, 'team box includes team defensive rebounds');
		assert.equal(result.homeTeam.statistics.reb, 6);
		assert.equal(result.homeTeam.statistics.tov, 3, 'provider team turnover count is authoritative');
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('Korisliiga transform preserves nulls and rebinds box-score sides to official schedule teams', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'korisliiga-transform-null-'));
	const rawDirectory = path.join(root, 'raw');
	await fs.mkdir(rawDirectory, { recursive: true });
	const stats = {
		min: '20:00', pts: 2, fgm: 1, fga: 2, fg3m: 0, fg3a: 0, ftm: 0, fta: 0,
		oreb: 0, dreb: 1, reb: 1, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0, plus_minus: 1,
	};
	try {
		await fs.writeFile(path.join(rawDirectory, 'F2026_fixture.json'), JSON.stringify({
			gameId: 'F2026_fixture', competitionId: 'korisliiga', seasonId: '2026', gameDate: '2026-10-01',
			// Deliberately reverse provider ordering; the official schedule defines Team A as the home/catalog side.
			homeTeam: { teamId: 'B', teamName: 'Away Team', score: 4, players: [{ playerId: 'p3', playerName: 'Away Player', statistics: stats }] },
			awayTeam: { teamId: 'A', teamName: 'Home Team', score: 5, players: [
				{ playerId: 'p1', playerName: 'Home One', statistics: stats },
				{ playerId: 'p2', playerName: 'Home Two', statistics: { ...stats, pts: undefined, fg3m: undefined, fga: 3, fg3a: 1 } },
			] },
		}));
		const schedule = {
			competitionId: 'korisliiga', season: '2026',
			teams: [
				{ public_id: 'team-a', name_en: 'Home Team', name_fi: 'Home Team', code3_en: 'HOM' },
				{ public_id: 'team-b', name_en: 'Away Team', name_fi: 'Away Team', code3_en: 'AWY' },
			],
			games: [{ game_public_id: 'fixture', localDate: '2026-10-01', status: 'CONFIRMED', score_a: 5, score_b: 4,
				team_a_public_id: 'team-a', team_a_name_en: 'Home Team', team_a_name_fi: 'Home Team',
				team_b_public_id: 'team-b', team_b_name_en: 'Away Team', team_b_name_fi: 'Away Team' }],
		};
		const result = await transformEurope(rawDirectory, '2026', { competitions: ['korisliiga'], schedules: [schedule] });
		const home = result.teams.find(row => row.game_id === 'F2026_fixture' && row.team_name === 'Home Team');
		const homeTwo = result.players.find(row => row.game_id === 'F2026_fixture' && row.player_name === 'Home Two');
		const game = result.europe_games.find(row => row.id === 'F2026_fixture');
		assert.ok(home && homeTwo && game);
		assert.equal(home.team_id, 'home-team');
		assert.equal(home.fgm, 2);
		assert.equal(home.fg3m, null);
		assert.equal(home.fg3_pct, null);
		assert.equal(home.pts, 5);
		assert.equal(homeTwo.pts, null);
		assert.equal(game.home_team_id, 'home-team');
		assert.equal(game.home_score, 5);
		assert.equal(result.players.some(row => row.team_id === 'home-team' && row.player_name === 'Team/Bench'), false);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
