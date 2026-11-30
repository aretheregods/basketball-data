import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { auditNblHistoricalScheduleLinkage, boxPairsMissingProviderTeams, boxTeamsMissingFromProviderCaptures, matchLegacyNblGame, matchLegacyNblGameByProviderId } from '../scripts/audit_nbl_historical_schedule_linkage.mjs';

const rows = [
	{ team_name: 'Brisbane Bullets', pts: 74 },
	{ team_name: 'Tasmania JackJumpers', pts: 83 },
];

test('historical NBL reconciliation accepts reversed home/away order only with both scores', () => {
	const result = matchLegacyNblGame(rows, [{
		homeTeamName: 'Tasmania JackJumpers', awayTeamName: 'Brisbane Bullets', homeScore: 83, awayScore: 74,
	}]);
	assert.equal(result.status, 'unique_exact_team_pair_and_score');
});

test('historical NBL reconciliation rejects score disagreement and reports duplicate matches', () => {
	const wrongScore = matchLegacyNblGame(rows, [{
		homeTeamName: 'Brisbane Bullets', awayTeamName: 'Tasmania JackJumpers', homeScore: 73, awayScore: 83,
	}]);
	assert.equal(wrongScore.status, 'team_pair_score_mismatch');
	const duplicate = matchLegacyNblGame(rows, [
		{ homeTeamName: 'Brisbane Bullets', awayTeamName: 'Tasmania JackJumpers', homeScore: 74, awayScore: 83 },
		{ homeTeamName: 'Tasmania JackJumpers', awayTeamName: 'Brisbane Bullets', homeScore: 83, awayScore: 74 },
	]);
	assert.equal(duplicate.status, 'ambiguous_exact_team_pair_and_score');
});

test('historical NBL reconciliation normalizes the provider alias NZ Breakers', () => {
	const result = matchLegacyNblGame([
		{ team_name: 'New Zealand Breakers', pts: 90 }, { team_name: 'Sydney Kings', pts: 87 },
	], [{ homeTeamName: 'NZ Breakers', awayTeamName: 'Sydney Kings', homeScore: 90, awayScore: 87 }]);
	assert.equal(result.status, 'unique_exact_team_pair_and_score');
});

test('NBL audit does not call teams missing when the season has no provider captures', () => {
	assert.deepEqual(boxTeamsMissingFromProviderCaptures(['Sydney Kings', 'Perth Wildcats'], []), []);
	assert.deepEqual(boxTeamsMissingFromProviderCaptures(['Sydney Kings', 'Perth Wildcats'], [{
		homeTeamName: 'Sydney Kings', awayTeamName: 'Adelaide 36ers',
	}]), ['Perth Wildcats']);
});

test('NBL audit reports box pairs with teams absent from available provider captures', () => {
	const rowsByGame = new Map([
		['g1', [{ team_name: 'Sydney Kings', pts: 90 }, { team_name: 'Perth Wildcats', pts: 88 }]],
		['g2', [{ team_name: 'Canberra Cannons', pts: 82 }, { team_name: 'Perth Wildcats', pts: 80 }]],
	]);
	const captures = [{ homeTeamName: 'Sydney Kings', awayTeamName: 'Perth Wildcats' }];
	assert.deepEqual(boxPairsMissingProviderTeams(rowsByGame, captures), [
		{ gameId: 'g2', teams: ['Canberra Cannons', 'Perth Wildcats'], scores: [82, 80] },
	]);
	assert.deepEqual(boxPairsMissingProviderTeams(rowsByGame, []), []);
});

test('NBL audit exposes provider score candidates for unresolved team-pair games', async (context) => {
	const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nbl-linkage-audit-'));
	context.after(async () => fs.rm(tempRoot, { recursive: true, force: true }));
	const databasePath = path.join(tempRoot, 'nbl.sqlite');
	const db = new DatabaseSync(databasePath);
	db.exec(`CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, team_name TEXT, pts INTEGER, season TEXT);
		INSERT INTO team_game_stats VALUES ('legacy-1','a','Sydney Kings',90,'2025');
		INSERT INTO team_game_stats VALUES ('legacy-1','b','Perth Wildcats',88,'2025');`);
	db.close();
	const captureDirectory = path.join(tempRoot, 'raw', 'pbp', '2025');
	await fs.mkdir(captureDirectory, { recursive: true });
	await fs.writeFile(path.join(captureDirectory, 'provider-game.json'), JSON.stringify({ data: {
		id: 'provider-1', home_team: { name: 'Sydney Kings' }, away_team: { name: 'Perth Wildcats' },
		start_time_datetime: '2025-01-01T08:00:00', home_score: 91, away_score: 88,
	} }));
	const report = await auditNblHistoricalScheduleLinkage(databasePath, path.join(tempRoot, 'raw'));
	assert.equal(report.seasons[0].pairScoreMismatchCandidates, 1);
	assert.deepEqual(report.seasons[0].unresolvedGames[0], {
		legacyGameId: 'legacy-1', status: 'team_pair_score_mismatch',
		teams: ['Sydney Kings', 'Perth Wildcats'], scores: [90, 88],
		providerCandidates: [{ providerGameId: 'provider-1', captureFile: 'provider-game.json',
			startTime: '2025-01-01T08:00:00', homeTeamName: 'Sydney Kings', awayTeamName: 'Perth Wildcats', homeScore: 91, awayScore: 88 }],
	});
});

test('historical NBL reconciliation refuses incomplete or same-team box pairs', () => {
	assert.equal(matchLegacyNblGame(rows.slice(0, 1), []).status, 'invalid_box_game_pair');
	assert.equal(matchLegacyNblGame([
		{ team_name: 'Brisbane Bullets', pts: 74 }, { team_name: 'Brisbane-Bullets', pts: 83 },
	], []).status, 'invalid_box_game_pair');
});

test('NBL shared provider ID disambiguates identical team-and-score signatures', () => {
	const rows = [
		{ team_name: 'Cairns Taipans', pts: 97 }, { team_name: 'Melbourne United', pts: 113 },
	];
	const providers = [
		{ providerGameId: 'provider-current', homeTeamName: 'Cairns Taipans', awayTeamName: 'Melbourne United', homeScore: 97, awayScore: 113 },
		{ providerGameId: 'provider-old', homeTeamName: 'Melbourne United', awayTeamName: 'Cairns Taipans', homeScore: 113, awayScore: 97 },
	];
	assert.equal(matchLegacyNblGame(rows, providers).status, 'ambiguous_exact_team_pair_and_score');
	assert.equal(matchLegacyNblGameByProviderId('O2026_provider-current', '2026', rows, providers).status, 'exact_provider_id_team_and_score');
	assert.equal(matchLegacyNblGameByProviderId('O2026_missing', '2026', rows, providers).status, 'no_provider_id_match');
});
