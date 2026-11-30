import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditDatabase } from '../scripts/audit_analysis_metric_inputs.mjs';

test('analysis input audit distinguishes observed zeros from missing fields and checks opponent denominators', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(`
			CREATE TABLE games (id TEXT, home_team_id TEXT, away_team_id TEXT, season_id TEXT, game_state TEXT, home_score REAL, away_score REAL);
			CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, season TEXT, pts REAL, fga REAL, fgm REAL, fg3m REAL, fg3a REAL, fta REAL, ftm REAL, tov REAL, oreb REAL, dreb REAL, reb REAL, min TEXT);
			CREATE TABLE player_game_stats (game_id TEXT, team_id TEXT, player_id TEXT, player_name TEXT, season TEXT, pts REAL, reb REAL, ast REAL, stl REAL, blk REAL, fga REAL, fgm REAL, fg3m REAL, fg3a REAL, fta REAL, ftm REAL, tov REAL, oreb REAL, dreb REAL, min TEXT);
			INSERT INTO games VALUES
				('G1','HOME','AWAY','2026','scheduled',80,75),
				('G2','HOME','AWAY','2026','scheduled',0,0);
			INSERT INTO team_game_stats VALUES
				('G1','HOME','2026',80,70,30,8,25,15,12,10,9,20,29,'200:00'),
				('G1','AWAY','2026',75,68,28,7,24,14,10,12,8,22,30,'200:00');
			INSERT INTO player_game_stats VALUES
				('G1','HOME','P1','Player One','2026',20,5,4,1,0,15,8,2,5,4,2,2,1,4,'30:00'),
				('G1','HOME','P2','Player Two','2026',0,0,0,0,0,NULL,0,0,0,0,0,0,0,0,'00:00'),
				('G1','HOME','P3','Player Three','2026',0,0,0,0,0,0,0,0,0,0,0,0,0,0,'10:00');
		`);
		const report = auditDatabase(db, 'TEST', 'memory');
		assert.deepEqual(report.player.candidateMetrics.fic40, { available: 2, unavailable: 1 });
		assert.deepEqual(report.seasons[0].playerFic40Blockers,
			{ missingMinutes: 0, zeroMinutes: 1, invalidMinutes: 0, missingFicComponents: 1 });
		assert.deepEqual(report.seasons[0].playerFic40Eligibility, {
			rows: 3,
			eligible: 2,
			ineligible: 1,
			primaryReasons: { eligible: 2, nonPlayerSummaryRow: 0, missingMinutes: 0, invalidMinutes: 0, zeroMinutes: 1, missingFicComponents: 0 },
			reasonFlags: { nonPlayerSummaryRow: 0, missingMinutes: 0, invalidMinutes: 0, zeroMinutes: 1, missingFicComponents: 1 },
			zeroMinuteRowsWithAllCountingStatsZero: 0,
			zeroMinuteRowsWithAnyNonzeroCountingStat: 0,
			zeroMinuteRowsWithMissingCountingStats: 1,
		});
		assert.deepEqual(report.seasons[0].playerTsBlockers, {
			missingPoints: 0, missingFga: 1, missingFta: 0, zeroAttemptsDenominator: 1, negativeAttemptsDenominator: 0,
		});
		assert.deepEqual(report.player.fields.pts, { observed: 3, missing: 0, zero: 2 });
		assert.deepEqual(report.player.fields.fga, { observed: 2, missing: 1, zero: 1 });
		assert.deepEqual(report.team.teamRatings, { available: 2, unavailable: 0 });
		assert.deepEqual(report.gameCatalogStatus, {
			stateCounts: { scheduled: 2 },
			nonFinalRowsWithResultScores: 1,
			finalRowsMissingScore: 0,
		});
		assert.deepEqual(report.team.teamRatingEligibility, {
			rows: 2,
			eligible: 2,
			ineligible: 0,
			primaryReasons: { eligible: 2, missingOpponentPair: 0, missingPoints: 0, missingPossessionComponents: 0, nonPositivePossessions: 0 },
			reasonFlags: { missingOpponentPair: 0, missingPoints: 0, missingPossessionComponents: 0, nonPositivePossessions: 0 },
		});
		assert.deepEqual(report.team.fourFactors.orbPct, { available: 2, unavailable: 0 });
		assert.equal(report.player.technicalFoulColumnPresent, false);
		assert.deepEqual(report.seasons[0].playerScoringCoherence, { comparable: 3, coherent: 3, inconsistent: 0 });
		assert.deepEqual(report.seasons[0].playerAdvancedRateInputs.efgPct, { available: 1, unavailable: 2 });
		assert.deepEqual(report.seasons[0].playerAdvancedRateInputs.orbPct, { available: 2, unavailable: 1 });
		assert.deepEqual(report.seasons[0].playerAdvancedRateInputs.doubleTripleDoubleInputs, { available: 3, unavailable: 0 });
		db.exec('DELETE FROM games');
		const withoutCatalog = auditDatabase(db, 'TEST', 'memory');
		assert.equal(withoutCatalog.team.boxOpponentPairedGames, 1);
		assert.equal(withoutCatalog.team.gameCatalogLinkedRows, 0);
		assert.deepEqual(withoutCatalog.team.teamRatings, { available: 2, unavailable: 0 });
		db.prepare("UPDATE player_game_stats SET pts = 1 WHERE player_id = 'P1'").run();
		assert.deepEqual(auditDatabase(db, 'TEST', 'memory').seasons[0].playerScoringCoherence,
			{ comparable: 3, coherent: 2, inconsistent: 1 });
		db.prepare(`INSERT INTO player_game_stats VALUES
			('G1','HOME','home_team','Team/Bench','2026',6,0,0,0,0,0,0,0,0,0,0,0,0,0,'00:00')`).run();
		const withTeamSummary = auditDatabase(db, 'TEST', 'memory');
		assert.equal(withTeamSummary.player.rows, 4);
		assert.equal(withTeamSummary.player.analysisPlayerRows, 3);
		assert.equal(withTeamSummary.player.nonPlayerSummaryRows, 1);
		assert.deepEqual(withTeamSummary.player.candidateMetrics.fic40, { available: 2, unavailable: 1 });
		assert.equal(withTeamSummary.player.fic40Eligibility.primaryReasons.nonPlayerSummaryRow, 1);
	} finally { db.close(); }
});
