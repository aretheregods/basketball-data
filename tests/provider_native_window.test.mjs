import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { detectVocabulary, summarizeProviderWindow } from '../scripts/audit_provider_native_window.mjs';

/**
 * @description Builds an in-memory league catalog with season-scoped team games.
 * @param {Array<{season: string, teamId: string, games: number, metricsFrom: number, vocabulary: string}>} seasons - Fixtures.
 * @returns {DatabaseSync} Database.
 */
function fixture(seasons) {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE games (id TEXT PRIMARY KEY, game_date TEXT, game_state TEXT, season_id TEXT);
		CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, season TEXT, provider_metrics TEXT);
	`);
	for (const season of seasons) {
		for (let index = 0; index < season.games; index++) {
			const gameId = `${season.season}-${season.teamId}-${index}`;
			db.prepare('INSERT INTO games VALUES (?,?,?,?)')
				.run(gameId, `${season.season.slice(0, 4)}-${String(10 + index).padStart(2, '0')}-01`, 'final', season.season);
			const metrics = index < season.metricsFrom ? null : JSON.stringify(
				season.vocabulary === 'bleague_official_boxscore'
					? { poss: 76.8, offRtg: 106.8, defRtg: 117.2, netRtg: -10.4 }
					: { possessions: 97, pace: 97.5, off_rating: 112.4, def_rating: 108.9, net_rating: 3.5 },
			);
			db.prepare('INSERT INTO team_game_stats VALUES (?,?,?,?)').run(gameId, season.teamId, season.season, metrics);
		}
	}
	return db;
}

test('a season is window-ready only when its opener carries a provider row', () => {
	const db = fixture([
		{ season: '2025', teamId: 't1', games: 6, metricsFrom: 0, vocabulary: 'nba_stats_v3' },
		{ season: '2026', teamId: 't1', games: 6, metricsFrom: 1, vocabulary: 'nba_stats_v3' },
	]);
	try {
		const report = summarizeProviderWindow(db);
		assert.ok(report);
		const [first, second] = report.seasons;
		assert.equal(first.season, '2025');
		assert.equal(first.teamRows, 6);
		assert.equal(first.coverage, 1);
		assert.equal(first.seasonOpenersWithMetrics, 1);
		assert.equal(first.firstFiveWithMetrics, 5);
		assert.equal(first.windowReady, true);
		assert.equal(second.coverage, 0.8333);
		assert.equal(second.seasonOpenersWithMetrics, 0);
		assert.equal(second.windowReady, false);
		// One ready season is not a multi-season window.
		assert.equal(report.supported, false);
	} finally {
		db.close();
	}
});

test('two covered seasons support a league-level window and each vocabulary is named', () => {
	const db = fixture([
		{ season: '2025', teamId: 't1', games: 6, metricsFrom: 0, vocabulary: 'nba_stats_v3' },
		{ season: '2026', teamId: 't1', games: 6, metricsFrom: 0, vocabulary: 'bleague_official_boxscore' },
	]);
	try {
		const report = summarizeProviderWindow(db);
		assert.ok(report);
		assert.equal(report.supported, true);
		assert.equal(report.seasons.every((season) => season.windowReady), true);
	} finally {
		db.close();
	}
});

test('vocabulary detection separates the stats v3 schema from the B.League official box', () => {
	assert.equal(detectVocabulary({ possessions: 97, off_rating: 112.4 }), 'nba_stats_v3');
	assert.equal(detectVocabulary({ poss: 76.8, offRtg: 106.8 }), 'bleague_official_boxscore');
	assert.equal(detectVocabulary({ something: 1 }), 'unrecognized');
});

test('a catalog without the provider slot is reported, not skipped', () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE games (id TEXT); CREATE TABLE team_game_stats (game_id TEXT);');
	try {
		const report = summarizeProviderWindow(db);
		assert.ok(report);
		assert.equal(report.supported, false);
		assert.match(report.reason, /no provider_metrics slot/);
	} finally {
		db.close();
	}
});
