import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
	POSSESSION_CANDIDATE_LEAGUES,
	measureStoredProviderPossessions,
} from '../scripts/audit_possession_candidate_league_coverage.mjs';

test('the league registry covers nine catalogs and names every gap', () => {
	assert.equal(POSSESSION_CANDIDATE_LEAGUES.length, 9);
	const leagues = POSSESSION_CANDIDATE_LEAGUES.map((entry) => entry.league);
	assert.deepEqual(leagues, [...new Set(leagues)]);
	const numeric = POSSESSION_CANDIDATE_LEAGUES.filter((entry) => entry.eventSchema === 'numeric');
	assert.deepEqual(numeric.map((entry) => entry.league), ['nba', 'wnba']);
	for (const entry of POSSESSION_CANDIDATE_LEAGUES) {
		if (entry.reference !== 'none') {
			assert.ok(entry.referenceSource, `${entry.league} names its reference source`);
		}
		// A league is scorable with a count reference and an event stream: the
		// numeric codes, or the crosswalk for a provider-string catalog.
		const scorable = entry.reference === 'provider-team-possessions'
			|| entry.reference === 'provider-shared-game-estimate';
		if (scorable) assert.equal(entry.blockedReason, null);
		else assert.ok(entry.blockedReason, `${entry.league} names what is missing`);
	}
});

test('stored provider possessions score the candidate and the box formula', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'possession-coverage-'));
	const databasePath = path.join(directory, 'catalog.sqlite');
	try {
		const db = new DatabaseSync(databasePath);
		db.exec(`
			CREATE TABLE games (id TEXT PRIMARY KEY, home_team_id TEXT, away_team_id TEXT);
			CREATE TABLE teams (id TEXT PRIMARY KEY, canonical_name TEXT, abbreviation TEXT);
			CREATE TABLE team_game_stats (game_id TEXT, team_id TEXT, fga REAL, oreb REAL, tov REAL, fta REAL, provider_metrics TEXT);
			CREATE TABLE game_play_by_play (event_id TEXT, game_id TEXT, period INTEGER, clock TEXT,
				seconds_remaining REAL, event_type TEXT, sub_type TEXT, team_id TEXT, player_id TEXT,
				description TEXT, home_score INTEGER, away_score INTEGER, shot_result TEXT);
		`);
		db.prepare('INSERT INTO games VALUES (?, ?, ?)').run('g1', 'H', 'A');
		db.prepare('INSERT INTO teams VALUES (?, ?, ?)').run('H', 'Home Team', null);
		db.prepare('INSERT INTO teams VALUES (?, ?, ?)').run('A', 'Away Team', null);
		// The candidate counts one possession per team; the box formula is worse on
		// purpose, so the beat-the-box criterion has something to test.
		db.prepare('INSERT INTO team_game_stats VALUES (?, ?, ?, ?, ?, ?, ?)')
			.run('g1', 'H', 1, 0, 0, 2, JSON.stringify({ possessions: 1 }));
		db.prepare('INSERT INTO team_game_stats VALUES (?, ?, ?, ?, ?, ?, ?)')
			.run('g1', 'A', 3, 0, 0, 0, JSON.stringify({ possessions: 1 }));
		const insert = db.prepare('INSERT INTO game_play_by_play VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
		const events = [
			['e1', 1, '12:00', 720, '12', null, null, null, 'Start of 1st Period', 0, 0, null],
			['e2', 1, '11:40', 700, '10', null, 'H', 'p1', 'Jump Ball won by H', 0, 0, null],
			['e3', 1, '11:10', 670, '1', null, 'H', 'p1', 'made layup', 2, 0, 'made'],
			// The away shot carries no team id: the candidate has to resolve it from
			// the catalog's own team name, exactly as the WNBA rows require.
			['e4', 1, '10:30', 630, '1', null, null, 'p2', 'Away Team layup', 2, 2, 'made'],
			['e5', 1, '0:00', 0, '13', null, null, null, 'End of 1st Period', 2, 2, null],
		];
		for (const event of events) insert.run(event[0], 'g1', ...event.slice(1));
		db.close();

		const measurement = measureStoredProviderPossessions(databasePath);
		assert.equal(measurement.pairedGames, 1);
		assert.equal(measurement.closedGames, 1);
		assert.equal(measurement.candidate.mae, 0);
		assert.equal(measurement.boxFormula.mae, 1.44);
		assert.equal(measurement.acceptance.accepted, true);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
	t.diagnostic('synthetic catalog scored');
});
