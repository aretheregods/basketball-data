import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditDatabase, parseMinutes } from '../scripts/audit_player_feature_readiness.mjs';

function fixtureDatabase() {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT, home_team_id TEXT, away_team_id TEXT);
		CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, fga REAL, fta REAL, tov REAL, min TEXT);
		CREATE TABLE player_game_stats (
			game_id TEXT, team_id TEXT, player_id TEXT, player_name TEXT, normalized_name TEXT,
			start_position TEXT, season TEXT, min TEXT, pts REAL, reb REAL, ast REAL, stl REAL, blk REAL,
			fga REAL, fgm REAL, fta REAL, ftm REAL, tov REAL
		);
		CREATE TABLE game_play_by_play (game_id TEXT, team_id TEXT, player_id TEXT, secondary_player_id TEXT);
		CREATE TABLE game_stints (
			game_id TEXT, home_lineup_hash TEXT, away_lineup_hash TEXT,
			duration_seconds REAL, possessions REAL, home_pts REAL, away_pts REAL
		);
		INSERT INTO games VALUES ('g1', 'home', 'away');
		INSERT INTO team_game_stats VALUES ('g1', 'home', 70, 20, 10, '200:00');
		INSERT INTO team_game_stats VALUES ('g1', 'away', 70, 20, 10, '200:00');
		INSERT INTO game_play_by_play VALUES ('g1', 'home', 'home1', 'away1');
		INSERT INTO game_play_by_play VALUES ('g1', 'home', 'home', NULL);
	`);
	const player = db.prepare(`INSERT INTO player_game_stats VALUES
		('g1', ?, ?, ?, ?, '', '2026', '20:00', 10, 2, 1, 1, 0, 8, 4, 2, 2, 1)`);
	for (const team of ['home', 'away']) {
		for (let index = 1; index <= 5; index++) {
			const id = `${team}${index}`;
			player.run(team, id, `Player ${id}`, `Player ${id}`);
		}
	}
	return db;
}

test('parses supported minute formats and rejects missing or invalid values', () => {
	assert.equal(parseMinutes('30:30'), 30.5);
	assert.equal(parseMinutes(24), 24);
	assert.equal(parseMinutes('0:00'), null);
	assert.equal(parseMinutes(''), null);
	assert.equal(parseMinutes('25:90'), null);
});

test('counts only roster-resolved, in-catalog, positive-exposure impact stints', () => {
	const db = fixtureDatabase();
	const insert = db.prepare('INSERT INTO game_stints VALUES (?, ?, ?, ?, ?, ?, ?)');
	const home = JSON.stringify(['home1', 'home2', 'home3', 'home4', 'home5']);
	const away = JSON.stringify(['away1', 'away2', 'away3', 'away4', 'away5']);
	insert.run('g1', home, away, 30, 12, 8, 7);
	insert.run('g1', JSON.stringify(['bad1', 'bad2', 'bad3', 'bad4', 'bad5']), away, 30, 12, 8, 7);
	insert.run('g1', home, away, 0, 12, 8, 7);
	const report = auditDatabase(db, 'TEST');
	assert.equal(report.stints.fiveOnFive, 3);
	assert.equal(report.stints.resolvedFiveOnFive, 2);
	assert.equal(report.stints.lineupPossessionCandidates, 2);
	assert.equal(report.stints.lineupPossessionCandidateGames, 1);
	assert.equal(report.stints.zeroDurationWithPoints, 1);
	assert.equal(report.stints.validImpactStints, 1);
	assert.equal(report.stints.validImpactGames, 1);
	assert.deepEqual(report.events, {
		totalEvents: 2, actorIds: 2, actorIdsMatchingGameRoster: 1,
		actorIdsInCatalogGames: 2, actorIdsInCatalogGamesMatchingRoster: 1,
		secondaryIds: 1, secondaryIdsMatchingGameRoster: 1,
		secondaryIdsInCatalogGames: 1, secondaryIdsInCatalogGamesMatchingRoster: 1,
		teamIds: 2, teamIdsMatchingCatalogSides: 2,
		actorCategories: { rosterPlayer: 1, teamActor: 1, unresolvedNonRoster: 0, missingActor: 0 },
	});
	assert.deepEqual(report.stints.failureReasons, {
		malformedLineup: 0, nonFivePlayerLineup: 0, unresolvedRoster: 1,
		missingCatalog: 0, missingPbp: 0, missingBox: 0,
		nonPositiveDuration: 1, nonPositivePossessions: 0, invalidPoints: 0,
	});
	assert.deepEqual(report.stints.exclusionReasonCombinations, { nonPositiveDuration: 1 });
	assert.deepEqual(report.seasons, [{
		season: '2026', total: 10, positiveMinutes: 10,
		fic40Available: 10, usageEstimateAvailable: 10,
	}]);
	db.close();
});

test('resolves a unique initials-and-surname provider alias to a box-score roster player', () => {
	const db = fixtureDatabase();
	const insert = db.prepare('INSERT INTO game_stints VALUES (?, ?, ?, ?, ?, ?, ?)');
	const home = JSON.stringify(['P. home1', 'P. home2', 'P. home3', 'P. home4', 'P. home5']);
	const away = JSON.stringify(['away1', 'away2', 'away3', 'away4', 'away5']);
	insert.run('g1', home, away, 30, 12, 8, 7);
	const report = auditDatabase(db, 'TEST');
	assert.equal(report.stints.resolvedFiveOnFive, 1);
	assert.equal(report.stints.validImpactStints, 1);
	db.close();
});
