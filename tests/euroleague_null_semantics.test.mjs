import test from 'node:test';
import assert from 'node:assert/strict';
import { EuroleagueEngine } from '../src/scrapers/europe/engines/EuroleagueEngine.mjs';

test('EuroLeague box-score mapping derives field goals from provider split counts and keeps absent values null', () => {
	const engine = new EuroleagueEngine();
	const mapped = engine.mapToUnifiedSchema('E2026_1', {
		Date: '2026-09-24', TeamA: 'Home', TeamB: 'Away', CodeTeamA: 'HOM', CodeTeamB: 'AWY', ScoreA: 10, ScoreB: 0,
	}, {
		Stats: [
			{
				TeamCode: 'HOM', Team: 'Home',
				totr: {
					Points: 10, FieldGoalsMade2: 2, FieldGoalsMade3: 1,
					FieldGoalsAttempted2: 4, FieldGoalsAttempted3: 3,
					FreeThrowsMade: 3, FreeThrowsAttempted: 4,
					OffensiveRebounds: 0, DefensiveRebounds: 2, TotalRebounds: 2,
					Assistances: 1, Steals: 0, Blocks: 0, Turnovers: 1, Fouls: 2,
				},
				PlayersStats: [{
					Player_ID: 'p1', Player: 'Player One', Minutes: '10:00', Points: 10,
					FieldGoalsMade2: 2, FieldGoalsMade3: 1,
					FieldGoalsAttempted2: 4, FieldGoalsAttempted3: 3,
					FreeThrowsMade: 3, FreeThrowsAttempted: 4, BlocksFavour: 2,
					OffensiveRebounds: 0, DefensiveRebounds: 1, TotalRebounds: 1, Assistances: 2,
					FoulsCommited: 3, Plusminus: -2,
				}, {
					Player_ID: 'p2', Player: 'Player Two', Minutes: '00:00', Points: 0,
					FieldGoalsMade2: 0, FieldGoalsMade3: 0,
					FieldGoalsAttempted2: 0, FieldGoalsAttempted3: 0,
					FreeThrowsMade: 0, FreeThrowsAttempted: 0,
				}],
			},
			{ TeamCode: 'AWY', Team: 'Away', totr: { Points: 0 }, PlayersStats: [] },
		],
	});

	assert.equal(mapped.homeTeam.statistics.fgm, 3);
	assert.equal(mapped.homeTeam.statistics.fga, 7);
	assert.equal(mapped.homeTeam.statistics.fg3m, 1);
	assert.equal(mapped.homeTeam.players[0].statistics.fgm, 3);
	assert.equal(mapped.homeTeam.players[0].statistics.fga, 7);
	assert.equal(mapped.homeTeam.players[0].statistics.blk, 2);
	assert.equal(mapped.homeTeam.players[0].statistics.pf, 3);
	assert.equal(mapped.homeTeam.players[0].statistics.plus_minus, -2);
	assert.equal(mapped.homeTeam.players[0].statistics.oreb, 0);
	assert.equal(mapped.homeTeam.players[0].statistics.dreb, 1);
	assert.equal(mapped.homeTeam.players[0].statistics.reb, 1);
	assert.equal(mapped.homeTeam.players[0].statistics.ast, 2);
	assert.equal(mapped.homeTeam.players[0].statistics.min, '10:00');
	assert.equal(mapped.homeTeam.players[1].statistics.fgm, 0);
	assert.equal(mapped.homeTeam.players[1].statistics.fga, 0);
	assert.equal(mapped.homeTeam.score, 10);
	assert.equal(mapped.awayTeam.score, 0);
});

test('EuroLeague mapper does not invent final scores when all score sources are absent', () => {
	const mapped = new EuroleagueEngine().mapToUnifiedSchema('E2026_1', {}, { Stats: [{ PlayersStats: [] }, { PlayersStats: [] }] });
	assert.equal(mapped.homeTeam.score, null);
	assert.equal(mapped.awayTeam.score, null);
});
