import test from 'node:test';
import assert from 'node:assert/strict';
import { auditNblProviderPossessionFeed } from '../scripts/audit_nbl_provider_possessions.mjs';

test('counts provider possession markers by participant and compares only complete aggregate box rows', () => {
	const home = { id: 'home-id', name: 'Home' };
	const away = { id: 'away-id', name: 'Away' };
	const report = auditNblProviderPossessionFeed({ data: {
		home_team: home,
		away_team: away,
		play_by_play: [
			{ action_type: 'possession', action_id: 1, team: home },
			{ action_type: 'possession', action_id: 2, team: away },
			{ action_type: 'possession', action_id: 3, team: { id: 'unexpected' } },
			{ action_type: 'shot', action_id: 4, team: home },
			{ action_type: 'possession', team: undefined },
		],
		calculated_team_statistics: [
			{ period: '0', team: 'home-id', field_goals_attempted: 10, free_throws_attempted: 4, offensive_rebounds: 2, turnovers: 3 },
			{ period: '1', team: 'home-id', field_goals_attempted: 3, free_throws_attempted: 0, offensive_rebounds: 1, turnovers: 1 },
		],
	} });

	assert.equal(report.markerCount, 4);
	assert.equal(report.stateRunCount, 3);
	assert.equal(report.missingTeam, 1);
	assert.equal(report.unknownTeam, 1);
	assert.equal(report.actionIdMissing, 1);
	assert.equal(report.paired[0].providerMarkerCount, 1);
	assert.equal(report.paired[0].providerStateRunCount, 1);
	assert.equal(report.paired[0].boxEstimate, 12.76);
	assert.equal(report.paired[1].boxEstimate, null);
});

test('reports duplicate provider action ids instead of silently deduplicating markers', () => {
	const team = { id: 'home-id', name: 'Home' };
	const report = auditNblProviderPossessionFeed({
		home_team: team,
		away_team: { id: 'away-id', name: 'Away' },
		play_by_play: [
			{ action_type: 'possession', period: 1, action_id: 7, team },
			{ action_type: 'possession', period: 1, action_id: 7, team },
			{ action_type: 'possession', period: 2, action_id: 7, team },
		],
	});
	assert.equal(report.markerCount, 3);
	assert.equal(report.duplicateSourceActionKeys, 1);
	assert.equal(report.stateRunCount, 2);
});

test('falls back to period-zero team match statistics when calculated team totals are absent', () => {
	const home = { id: 'home-id', name: 'Home' };
	const report = auditNblProviderPossessionFeed({
		home_team: home,
		away_team: { id: 'away-id', name: 'Away' },
		play_by_play: [{ action_type: 'possession', period: 1, action_id: 1, team: home }],
		team_match_statistics: [
			{ period: '0', team: 'home-id', field_goals_attempted: 10, free_throws_attempted: 0, offensive_rebounds: 1, turnovers: 2 },
			{ period: '1', team: 'home-id', field_goals_attempted: 3, free_throws_attempted: 0, offensive_rebounds: 0, turnovers: 1 },
		],
	});
	assert.equal(report.paired[0].boxEstimate, 11);
});

test('keeps null box-score inputs unavailable while accepting observed zeros', () => {
	const home = { id: 'home-id', name: 'Home' };
	const away = { id: 'away-id', name: 'Away' };
	const report = auditNblProviderPossessionFeed({
		home_team: home,
		away_team: away,
		play_by_play: [],
		calculated_team_statistics: [
			{ period: 0, team: 'home-id', field_goals_attempted: 0, free_throws_attempted: 0, offensive_rebounds: 0, turnovers: 0 },
			{ period: 0, team: 'away-id', field_goals_attempted: null, free_throws_attempted: 0, offensive_rebounds: 0, turnovers: 0 },
		],
	});
	assert.equal(report.paired[0].boxEstimate, 0);
	assert.equal(report.paired[1].boxEstimate, null);
});
