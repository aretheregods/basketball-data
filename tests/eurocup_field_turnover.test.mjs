import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
	readEventTypeInventory,
	readSeasonFields,
	summarizeFieldTurnover,
} from '../scripts/audit_eurocup_field_turnover.mjs';

/**
 * @description Creates an in-memory catalog with the three columns the audit reads.
 * @param {Array<Object>} games - Rows of `{season, home, away, state, homeScore, awayScore, eventType}`.
 * @returns {DatabaseSync} Open in-memory database.
 */
function catalog(games) {
	const database = new DatabaseSync(':memory:');
	database.exec(`CREATE TABLE games (
		season_id TEXT, home_team_id TEXT, away_team_id TEXT, game_state TEXT,
		home_score INTEGER, away_score INTEGER, event_type TEXT, is_special_event INTEGER
	)`);
	const insert = database.prepare(
		`INSERT INTO games VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	for (const game of games) {
		insert.run(
			game.season,
			game.home,
			game.away,
			game.state ?? 'final',
			game.homeScore ?? 80,
			game.awayScore ?? 70,
			game.eventType ?? 'league_game',
			game.specialEvent ?? 0,
		);
	}
	return database;
}

test('a carried club is counted once even when it played both sides of a fixture', () => {
	const database = catalog([
		{ season: '2024', home: 'a', away: 'b' },
		{ season: '2024', home: 'b', away: 'a' },
	]);
	const fields = readSeasonFields(database);
	database.close();

	assert.equal(fields.get('2024').size, 2);
});

test('a scheduled game does not put a club in the field', () => {
	const database = catalog([
		{ season: '2024', home: 'a', away: 'b' },
		{ season: '2024', home: 'c', away: 'd', state: 'scheduled', homeScore: null, awayScore: null },
	]);
	const fields = readSeasonFields(database);
	database.close();

	assert.deepEqual([...fields.get('2024')].sort(), ['a', 'b']);
});

test('turnover reports carried, leaving and entering clubs between seasons', () => {
	const database = catalog([
		{ season: '2024', home: 'a', away: 'b' },
		{ season: '2024', home: 'c', away: 'd' },
		{ season: '2025', home: 'a', away: 'c' },
		{ season: '2025', home: 'e', away: 'f' },
	]);
	const { seasons, transitions } = summarizeFieldTurnover(readSeasonFields(database));
	database.close();

	assert.deepEqual(
		seasons.map((season) => [season.season, season.fieldSize]),
		[
			['2024', 4],
			['2025', 4],
		],
	);
	assert.deepEqual(transitions, [
		{
			from: '2024',
			to: '2025',
			carried: 2,
			leftField: 2,
			enteredField: 2,
			carriedShareOfFrom: 0.5,
			carriedShareOfNext: 0.5,
		},
	]);
	assert.equal(seasons[1].carriedIntoNextSeason, null);
	assert.equal(seasons[1].nextSeasonFieldSize, null);
});

test('a club entering after an empty season is still turnover, not a carried club', () => {
	const database = catalog([
		{ season: '2024', home: 'a', away: 'b' },
		{ season: '2026', home: 'a', away: 'b' },
	]);
	const { transitions } = summarizeFieldTurnover(readSeasonFields(database));
	database.close();

	// 2024 -> 2026 are consecutive catalog seasons, so nothing is inferred about 2025.
	assert.equal(transitions.length, 1);
	assert.equal(transitions[0].carried, 2);
	assert.equal(transitions[0].carriedShareOfFrom, 1);
});

test('the event-type inventory makes a missing qualifying round a measurement', () => {
	const database = catalog([
		{ season: '2024', home: 'a', away: 'b' },
		{ season: '2024', home: 'c', away: 'd', eventType: 'qualifier', specialEvent: 1 },
	]);
	const plain = catalog([{ season: '2024', home: 'a', away: 'b' }]);

	const withQualifier = readEventTypeInventory(database);
	const withoutQualifier = readEventTypeInventory(plain);
	database.close();
	plain.close();

	assert.deepEqual(withQualifier, [
		{ eventType: 'league_game', specialEvent: 0, rows: 1 },
		{ eventType: 'qualifier', specialEvent: 1, rows: 1 },
	]);
	assert.deepEqual(withoutQualifier, [
		{ eventType: 'league_game', specialEvent: 0, rows: 1 },
	]);
});
