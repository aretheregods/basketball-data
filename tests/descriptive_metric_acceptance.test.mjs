import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	auditLeagueCoverage, auditOpponentFic40, auditProviderParity, auditTeamRatingCoverage,
	auditTeamRatingProviderParity, buildMetricContext, computeMetric, DESCRIPTIVE_METRICS,
	TEAM_RATING_METRICS, runFic40SelfCheck, runFormulaSelfCheck,
} from '../scripts/audit_descriptive_metric_acceptance.mjs';

test('formula self-check replays the shipped player-box-rates-v2 fixture', () => {
	const check = runFormulaSelfCheck();
	assert.equal(check.passed, true, JSON.stringify(check.comparisons.filter((entry) => !entry.matches)));
	assert.equal(check.comparisons.length, 15);
});

test('FIC40 self-check replays the shipped player FIC40 fixture', () => {
	const check = runFic40SelfCheck();
	assert.equal(check.passed, true, JSON.stringify(check));
	assert.deepEqual(check.computed, { value: 42, fic: 21, minutes: 20 });
});

test('every team-rating metric declares its acceptance fields and a status', () => {
	for (const metric of TEAM_RATING_METRICS) {
		assert.ok(metric.formula, `${metric.key} formula`);
		assert.ok(metric.denominator, `${metric.key} denominator`);
		assert.ok(metric.minuteConvention, `${metric.key} minute convention`);
		assert.ok(metric.nullPolicy, `${metric.key} null policy`);
		assert.ok(Array.isArray(metric.exclusions) && metric.exclusions.length > 0, `${metric.key} exclusions`);
	}
	const keys = TEAM_RATING_METRICS.map((metric) => metric.key);
	assert.deepEqual(keys, ['estimatedPossessions', 'offensiveRating', 'defensiveRating', 'netRating', 'pace', 'opponentFic40Context']);
});

test('every registered metric declares its acceptance fields and a status', () => {
	for (const metric of DESCRIPTIVE_METRICS) {
		assert.ok(metric.key, 'metric key');
		assert.ok(metric.formula, `${metric.key} formula`);
		assert.ok(metric.denominator, `${metric.key} denominator`);
		assert.ok(metric.minuteConvention, `${metric.key} minute convention`);
		assert.ok(metric.nullPolicy, `${metric.key} null policy`);
		assert.ok(Array.isArray(metric.exclusions) && metric.exclusions.length > 0, `${metric.key} exclusions`);
		assert.ok(['provider_parity', 'provider_comparator_mismatch', 'box_derived_only', 'specified_not_implemented', 'unavailable_source']
			.includes(metric.status), `${metric.key} status ${metric.status}`);
	}
	const technicalFouls = DESCRIPTIVE_METRICS.find((metric) => metric.key === 'technicalFouls');
	assert.equal(technicalFouls.status, 'unavailable_source');
	assert.equal(DESCRIPTIVE_METRICS.find((metric) => metric.key === 'pointsPerShot').status, 'box_derived_only');
	assert.equal(DESCRIPTIVE_METRICS.find((metric) => metric.key === 'paceAdjustedPointsPerMinute').status, 'box_derived_only');
});

function bleagueTeam(name, overrides = {}) {
	return {
		Category: 3, PeriodCategory: 18, TeamNameE: name, PlayTime: '200:00',
		Point: 90, PT2M: 20, PT2A: 40, PT3M: 10, PT3A: 30, FTA: 20, TO: 12, AS: 20,
		RB_OFF: 8, RB_DEF: 26, RB_TOT: 34, EFG: 0.5, TS: 0.5, ...overrides,
	};
}

function bleaguePlayer(teamName, overrides = {}) {
	return {
		Category: 1, PeriodCategory: 18, TeamNameE: teamName, PlayerID: 'p1', PlayTime: '20:00',
		Point: 20, PT2M: 5, PT2A: 10, PT3M: 2, PT3A: 5, FTM: 4, FTA: 4, TO: 2, AS: 4,
		RB_OFF: 2, RB_DEF: 3, RB_TOT: 5, ST: 1, BS: 1,
		AST_TO: 2, EFG: 8 / 15, TS: 20 / (2 * (15 + 0.44 * 4)),
		USG: 100 * (15 + 0.44 * 4 + 2) * 40 / (20 * (70 + 0.44 * 20 + 12)),
		...overrides,
	};
}

test('provider parity covers every published field and names the unpublished ones', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'descriptive-metric-audit-'));
	try {
		const home = [bleagueTeam('Home'), bleaguePlayer('Home')];
		const away = [bleagueTeam('Away'), bleaguePlayer('Away', { PlayerID: 'p2' })];
		fs.writeFileSync(path.join(directory, 'game-1.json'), JSON.stringify({ HomeBoxscores: home, AwayBoxscores: away }));
		const report = auditProviderParity(directory);
		assert.equal(report.capturedGames, 1);
		assert.deepEqual(Object.keys(report.auditedMetrics).sort(),
			['assistsPerTurnover', 'effectiveFieldGoalPercentage', 'trueShootingPercentage', 'usageEstimate']);
		for (const entry of Object.values(report.auditedMetrics)) {
			assert.equal(entry.compared, 2);
			assert.equal(entry.maxAbsoluteError, 0);
		}
		const unpublished = report.nonParityMetrics.map((entry) => entry.key);
		assert.ok(unpublished.includes('offensiveReboundPercentage'));
		assert.ok(unpublished.includes('handsOnBuckets'));
		assert.ok(unpublished.includes('technicalFouls'));
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

function databaseRows() {
	const teams = [
		{ game_id: 'g1', team_id: 'a', min: '200:00', fgm: 30, fga: 70, fta: 20, tov: 12, oreb: 8, dreb: 26, reb: 34, ast: 20, stl: 7, blk: 3, pts: 90, fg3m: 10, fg3a: 30, ftm: 12 },
		{ game_id: 'g1', team_id: 'b', min: '200:00', fgm: 28, fga: 68, fta: 18, tov: 14, oreb: 7, dreb: 24, reb: 31, ast: 18, stl: 6, blk: 2, pts: 86, fg3m: 8, fg3a: 26, ftm: 14 },
	];
	const players = [
		{ game_id: 'g1', team_id: 'a', player_id: '1', player_name: 'One', min: '40', pts: 20, reb: 6, ast: 4, stl: 1, blk: 1, fga: 15, fgm: 8, fg3m: 2, fg3a: 5, fta: 4, ftm: 3, tov: 2, oreb: 2, dreb: 4 },
		{ game_id: 'g1', team_id: 'a', player_id: '2', player_name: 'Two', min: '40', pts: 10, reb: 5, ast: 3, stl: 1, blk: 0, fga: 12, fgm: 5, fg3m: 1, fg3a: 4, fta: 2, ftm: 1, tov: 0, oreb: 1, dreb: 4 },
		{ game_id: 'g1', team_id: 'a', player_id: 'a_team', player_name: 'TEAM', min: '200:00', pts: 90 },
		{ game_id: 'g1', team_id: 'b', player_id: '3', player_name: 'Three', min: '40', pts: 18, reb: 7, ast: 5, stl: 2, blk: 1, fga: 14, fgm: 7, fg3m: 3, fg3a: 6, fta: 3, ftm: 2, tov: 3, oreb: 2, dreb: 5 },
	];
	return { teams, players, playerColumns: new Set(['game_id', 'team_id', 'min', 'pts']) };
}

test('coverage counts exclude non-player summary rows and attribute each blocker', () => {
	const rows = databaseRows();
	const report = auditLeagueCoverage(rows);
	assert.equal(report.analysisPlayerRows, 3);
	assert.equal(report.technicalFoulColumnPresent, false);
	// HOB needs only player FGM/AST plus a positive team FGM, so no row is blocked.
	assert.equal(report.metrics.handsOnBuckets.coverage, 1);
	// The zero-turnover row is unavailable for AST/TO without being called an error.
	const assistsPerTurnover = report.metrics.assistsPerTurnover;
	assert.equal(assistsPerTurnover.eligibleRows, 2);
	assert.equal(assistsPerTurnover.blockers.nonPositiveDenominator, 1);
	// PPS is implemented from player counts alone; PPR stays blocked without pace.
	assert.equal(report.metrics.pointsPerShot.coverage, 1);
	assert.equal(report.metrics.pointsPerShot.status, 'box_derived_only');
	assert.equal(report.metrics.paceAdjustedPointsPerMinute.coverage, 0);
	assert.equal(report.metrics.paceAdjustedPointsPerMinute.status, 'box_derived_only');
	// Without play-by-play the team-versus-player rebound gap is reported as unexplained,
	// never silently treated as a transform defect.
	assert.equal(report.teamReboundAndTurnoverAttribution.teamGamesWithoutPbpRebounds, 2);
	assert.equal(report.teamReboundAndTurnoverAttribution.teamGamesWithPbpRebounds, 0);
	// The team row carries the official total, so a total above the player sum is a
	// team-level event, not a mismatch. A total below it would be the defect signal.
	assert.equal(report.playerToTeamSourceReconciliation.oreb.teamLevelResidual, 2);
	assert.equal(report.playerToTeamSourceReconciliation.oreb.teamValueBelowPlayerSum, 0);
	assert.equal(report.playerToTeamSourceReconciliation.oreb.explainedByUnattributedEvents, 0);
});

test('a team total above the player sum is explained by unattributed play-by-play events', () => {
	const rows = databaseRows();
	// Team a: 8 OREB and 26 DREB, but players own 3 and 8. The missing rebounds are
	// team rebounds: events that name the team and no player.
	rows.pbpEvents = [
		...Array.from({ length: 5 }, () => ({ gameId: 'g1', teamId: 'a', eventType: 'O', hasPlayer: false })),
		...Array.from({ length: 18 }, () => ({ gameId: 'g1', teamId: 'a', eventType: 'D', hasPlayer: false })),
		...Array.from({ length: 5 }, () => ({ gameId: 'g1', teamId: 'b', eventType: 'O', hasPlayer: false })),
		...Array.from({ length: 19 }, () => ({ gameId: 'g1', teamId: 'b', eventType: 'D', hasPlayer: false })),
	];
	const report = auditLeagueCoverage(rows);
	assert.equal(report.teamReboundAndTurnoverAttribution.teamGamesWithPbpRebounds, 2);
	assert.equal(report.teamReboundAndTurnoverAttribution.teamGamesWithPbpReboundsExact, 2);
	assert.equal(report.playerToTeamSourceReconciliation.oreb.explainedByUnattributedEvents, 10);
});

test('team minutes that ignore overtime are derived from the player rows, not from rounding', () => {
	const rows = databaseRows();
	// One extra period: the roster logs 225 player-minutes against a fixed 200-minute
	// team total, so the game-minute denominator has to become 45.
	rows.teams[0].min = '200:00';
	rows.players[0].min = '112.5';
	rows.players[1].min = '112.5';
	rows.players[3].min = '200';
	const report = auditLeagueCoverage(rows);
	assert.equal(report.minutesReconciliation.buckets.overFiveMinutes, 1);
	assert.equal(report.minutesReconciliation.buckets.exact, 1);
	assert.equal(report.minutesReconciliation.overtimeTeamGames, 1);
	assert.ok(report.minutesReconciliation.rowsWhereDerivedMinutesChangeValue > 0);
	const residual = report.minutesReconciliation.largeResiduals.at(-1);
	assert.equal(residual.teamMinutes, 200);
	assert.equal(residual.playerMinutesSum, 225);
});

test('a one-to-five minute roster excess is reported but not turned into overtime', () => {
	const rows = databaseRows();
	// A three-minute roster excess is a data defect; do not invent an extra period.
	rows.teams[0].min = '200:00';
	rows.players[0].min = '40';
	rows.players[1].min = '40';
	rows.players[3].min = '200';
	rows.players.push({ game_id: 'g1', team_id: 'a', player_id: '9', player_name: 'Nine', min: '123', pts: 0, reb: 0, ast: 0, stl: 0, blk: 0, fga: 0, fgm: 0, fg3m: 0, fg3a: 0, fta: 0, ftm: 0, tov: 0, oreb: 0, dreb: 0 });
	const report = auditLeagueCoverage(rows);
	assert.equal(report.minutesReconciliation.buckets.withinFiveMinutes, 1);
	assert.equal(report.minutesReconciliation.overtimeTeamGames, 0);
	assert.equal(report.minutesReconciliation.rowsWhereDerivedMinutesChangeValue, 0);
});

test('an unavailable source field returns null rather than zero', () => {
	const context = buildMetricContext({
		min: '20', pts: 10, reb: 4, ast: 2, stl: 1, blk: 0, fga: 8, fgm: 4, fg3m: 1,
		fg3a: 3, fta: 2, ftm: 1, tov: 1, oreb: 1, dreb: 3,
	}, { min: '200:00', fgm: 30, fga: 70, fta: 20, tov: 12, oreb: 8, dreb: 26, reb: 34 },
	{ fga: 68, fg3a: 26, oreb: 7, dreb: 24, reb: 31, tov: 14, fta: 18 });
	assert.ok(Math.abs(computeMetric('trueShootingPercentage', context).value - 10 / (2 * (8 + 0.44 * 2))) < 1e-12);
	const missingAssists = buildMetricContext({ min: '20', fga: 8, fgm: 4, fg3m: 1, fta: 2 }, { min: '200:00', fgm: 30 }, null);
	assert.equal(computeMetric('handsOnBuckets', missingAssists).value, null);
	assert.equal(computeMetric('blockPercentage', missingAssists).value, null);
});

test('team ratings are compared to provider POSS/OFFRTG/DEFRTG/NETRTG and expose the input variant', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'team-rating-audit-'));
	try {
		// Provider team summaries are the native source. Home OREB/DREB differ from the
		// player sum by team rebounds, which is exactly what the transform used to drop.
		// The away row also carries a 225:00 overtime PlayTime.
		const homeTeam = bleagueTeam('Home', {
			Point: 90, PT2M: 20, PT2A: 40, PT3M: 10, PT3A: 30, FTA: 20, TO: 12,
			RB_OFF: 8, RB_DEF: 26, RB_TOT: 34, PlayTime: '200:00',
			POSS: 80, OFFRTG: 112.5, DEFRTG: 110, NETRTG: 2.5,
		});
		const awayTeam = bleagueTeam('Away', {
			Point: 88, PT2M: 20, PT2A: 36, PT3M: 10, PT3A: 34, FTA: 18, TO: 14,
			RB_OFF: 10, RB_DEF: 24, RB_TOT: 34, PlayTime: '225:00',
			POSS: 80, OFFRTG: 110, DEFRTG: 112.5, NETRTG: -2.5,
		});
		const home = [
			homeTeam,
			bleaguePlayer('Home', { PlayerID: 'h1', Point: 50, PT2M: 12, PT2A: 22, PT3M: 5, PT3A: 15, FTA: 10, TO: 6, RB_OFF: 4, RB_DEF: 14, RB_TOT: 18, ST: 1, BS: 1 }),
			bleaguePlayer('Home', { PlayerID: 'h2', Point: 40, PT2M: 8, PT2A: 18, PT3M: 5, PT3A: 15, FTA: 10, TO: 6, RB_OFF: 2, RB_DEF: 10, RB_TOT: 12, ST: 0, BS: 0 }),
		];
		const away = [
			awayTeam,
			bleaguePlayer('Away', { PlayerID: 'a1', Point: 50, PT2M: 10, PT2A: 20, PT3M: 7, PT3A: 17, FTA: 9, TO: 7, RB_OFF: 6, RB_DEF: 13, RB_TOT: 19, ST: 1, BS: 0 }),
			bleaguePlayer('Away', { PlayerID: 'a2', Point: 38, PT2M: 6, PT2A: 16, PT3M: 7, PT3A: 17, FTA: 9, TO: 7, RB_OFF: 4, RB_DEF: 11, RB_TOT: 15, ST: 0, BS: 1 }),
		];
		fs.writeFileSync(path.join(directory, 'game-1.json'), JSON.stringify({ HomeBoxscores: home, AwayBoxscores: away }));
		const report = auditTeamRatingProviderParity(directory);
		assert.equal(report.capturedGames, 1);
		assert.equal(report.rowsWithProvider, 2);
		// The provider ratings are arithmetic from its own shared possession value.
		assert.equal(report.providerInternal.maxAbsoluteError, 0);
		// Production team rows drop team rebounds; the provider-native variant must be closer.
		assert.equal(report.productionPossessions.compared, 2);
		assert.equal(report.providerInputPossessions.compared, 2);
		assert.ok(report.providerInputPossessions.meanAbsoluteError < report.productionPossessions.meanAbsoluteError);
		assert.ok(report.teamReboundGap.oreb.teamRowsWithGap > 0);
		// The provider reuses one POSS per game for both team rows, so the
		// like-for-like test is the game-average box estimate, not a per-team one.
		assert.equal(report.providerPossScope.gamesWithBothSides, 1);
		assert.equal(report.providerPossScope.sharedGames, 1);
		assert.equal(report.sharedPossessionComparison.production.compared, 1);
		// The shared value sits between the two team estimates, so averaging the
		// two estimates reproduces the per-team mean absolute error exactly: the
		// comparator scope is not the source of the residual, the transform is.
		assert.ok(Math.abs(report.sharedPossessionComparison.production.meanAbsoluteError
			- report.productionPossessions.meanAbsoluteError) < 1e-9);
		assert.ok(report.sharedPossessionComparison.providerInput.meanAbsoluteError
			<= report.providerInputPossessions.meanAbsoluteError);
		assert.equal(report.overtimeTeamRows, 1);
		assert.equal(report.playTimeValues['225:00'], 1);
		// A box estimate that does not reproduce the provider value is a measured
		// mismatch, never a parity claim.
		assert.equal(report.auditedMetrics.estimatedPossessions.within0_0001, 0);
		// Without a database the shipped variant is unavailable rather than silently
		// substituted with the player-sum reference.
		assert.equal(report.shippedPossessions.compared, 0);
		assert.equal(report.shippedMetrics.offensiveRating.compared, 0);

		// Re-run with the rows the transform now writes: official provider counts and the
		// real game length. The shipped estimate must land exactly on the provider-native
		// variant, because no player-summed rebound or turnover survives the transform.
		const shipped = auditTeamRatingProviderParity(directory, { shippedTeamRows: [
			{ game_id: 'game-1', team_name: 'Home', min: '200:00', fga: 70, oreb: 8, tov: 12, fta: 20 },
			{ game_id: 'game-1', team_name: 'Away', min: '225:00', fga: 70, oreb: 10, tov: 14, fta: 18 },
		] });
		assert.equal(shipped.shippedRowsMatched, 2);
		assert.equal(shipped.shippedPossessions.compared, 2);
		assert.equal(shipped.shippedPossessions.meanAbsoluteError, shipped.providerInputPossessions.meanAbsoluteError);
		assert.ok(shipped.shippedPossessions.meanAbsoluteError < shipped.productionPossessions.meanAbsoluteError);
		assert.equal(shipped.shippedMetrics.estimatedPossessions.compared, 2);
		assert.equal(shipped.shippedMetrics.offensiveRating.compared, 2);
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test('opponent FIC40 is an unweighted roster mean and reports its divergence from minutes weighting', () => {
	const players = [
		{ game_id: 'g1', team_id: 'a', player_id: 'a1', player_name: 'A1', min: '40', pts: 20, reb: 5, ast: 4, stl: 1, blk: 1, fga: 15, fgm: 8, fta: 4, ftm: 3, tov: 2, oreb: 0, dreb: 0 },
		{ game_id: 'g1', team_id: 'a', player_id: 'a2', player_name: 'A2', min: '10', pts: 5, reb: 1, ast: 1, stl: 0, blk: 0, fga: 5, fgm: 2, fta: 1, ftm: 1, tov: 0, oreb: 0, dreb: 0 },
		{ game_id: 'g1', team_id: 'b', player_id: 'b1', player_name: 'B1', min: '40', pts: 18, reb: 7, ast: 5, stl: 2, blk: 1, fga: 14, fgm: 7, fta: 3, ftm: 2, tov: 3, oreb: 0, dreb: 0 },
	];
	const report = auditOpponentFic40(players);
	assert.equal(report.teamGamesCompared, 1);
	assert.equal(report.rosterPlayers, 3);
	assert.equal(report.eligiblePlayers, 3);
	assert.equal(report.coverage, 1);
	// Team a's opponents are one player (no divergence); team b's opponents are
	// a 21.0 and a 16.0 FIC40 on 40 and 10 minutes: simple mean 18.5, minutes-weighted 20.0.
	assert.equal(report.unweightedVersusMinutesWeighted.compared, 2);
	assert.equal(report.unweightedVersusMinutesWeighted.maxDifference, 1.5);
	assert.equal(report.unweightedVersusMinutesWeighted.meanAbsoluteDifference, 0.75);
});

test('team-rating coverage counts team-games, not games, and reports provider-native rows', () => {
	const rows = databaseRows();
	const report = auditTeamRatingCoverage(rows);
	assert.equal(report.capturedGames, 1);
	assert.equal(report.teamGames, 2);
	assert.equal(report.metrics.estimatedPossessions.coverage, 1);
	assert.equal(report.metrics.netRating.coverage, 1);
	assert.equal(report.providerNativeRatingRows, 0);
	assert.equal(report.providerNativeRatingCoverage, 0);
	assert.equal(report.opponentFic40.teamGamesCompared, 1);
});
