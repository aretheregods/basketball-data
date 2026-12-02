import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';

import { summarizeLeague } from '../scripts/audit_league_readiness.mjs';

/** @type {string} */
let root;

/**
 * @description Creates a staging database with the shared league schema.
 * @param {string} name - File name inside the temporary `data/SQL` directory.
 * @returns {DatabaseSync} Open database (caller closes).
 */
function createDatabase(name) {
	const directory = path.join(root, 'data/SQL');
	fs.mkdirSync(directory, { recursive: true });
	const db = new DatabaseSync(path.join(directory, name));
	db.exec(`
		CREATE TABLE games (
			id TEXT PRIMARY KEY, season_id TEXT, game_date TEXT, game_state TEXT,
			home_team_id TEXT, away_team_id TEXT, home_score INTEGER, away_score INTEGER
		);
		CREATE TABLE team_game_stats (
			game_id TEXT, team_id TEXT, season TEXT, pts INTEGER, provider_metrics TEXT
		);
		CREATE TABLE player_game_stats (game_id TEXT, player_id TEXT, minutes_played REAL);
		CREATE TABLE game_play_by_play (game_id TEXT, event_id TEXT);
		CREATE TABLE game_stints (game_id TEXT);
	`);
	return db;
}

before(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'league-readiness-'));
	const db = createDatabase('WNBA.sqlite');
	// The WNBA labels the game season `WNBA2025` while the team rows say `2025`; the audit must
	// count rows by game identity rather than by the two labels agreeing.
	const insertGame = db.prepare('INSERT INTO games VALUES (?,?,?,?,?,?,?,?)');
	const insertTeam = db.prepare('INSERT INTO team_game_stats VALUES (?,?,?,?,?)');
	const insertPlayer = db.prepare('INSERT INTO player_game_stats VALUES (?,?,?)');
	const insertEvent = db.prepare('INSERT INTO game_play_by_play VALUES (?,?)');
	for (let index = 0; index < 12; index += 1) {
		const gameId = `game${index}`;
		const date = `2025-06-${String(index + 1).padStart(2, '0')}`;
		insertGame.run(gameId, 'WNBA2025', date, 'final', '1', '2', 80, 75);
		insertTeam.run(gameId, '1', '2025', 80, '{"possessions": 90}');
		insertTeam.run(gameId, '2', '2025', 75, '{"possessions": 90}');
		insertPlayer.run(gameId, 'p1', 30);
		if (index < 10) insertEvent.run(gameId, `${gameId}-e1`);
	}
	// A future fixture must not count as stale, and a past scheduled row must.
	insertGame.run('future', 'WNBA2025', '2027-01-01', 'scheduled', '1', '2', null, null);
	insertGame.run('stale', 'WNBA2025', '2025-06-20', 'scheduled', '1', '2', null, null);
	db.close();
});

after(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe('league readiness audit', () => {
	it('counts team rows through the game identity, not the season label', () => {
		const summary = summarizeLeague(path.join(root, 'data/SQL/WNBA.sqlite'), '2026-12-02');
		const season = summary.seasons.find((entry) => entry.season === 'WNBA2025');
		assert.equal(season.finalGames, 12);
		assert.equal(season.teamRows, 24);
		assert.equal(season.teams, 2);
		assert.equal(season.providerRows, 24);
		assert.equal(season.playerRows, 12);
		assert.equal(season.staleScheduled, 1);
	});

	it('keeps a single-season league unmeasurable and reports PBP coverage on finals only', () => {
		const summary = summarizeLeague(path.join(root, 'data/SQL/WNBA.sqlite'), '2026-12-02');
		assert.equal(summary.usableSeasons, 1);
		assert.equal(summary.readiness.boxModel, false);
		assert.equal(summary.readiness.providerSeries, false);
		// 10 of 12 finals carry events, which is below the 95% delivery threshold.
		assert.equal(summary.playByPlay.finalGamesWithEvents, 10);
		assert.equal(summary.readiness.playByPlay, false);
	});

	it('reports an empty catalog instead of pretending the league is unsupported', () => {
		// A catalog file with no tables at all, as the empty Korisliiga duplicates are today.
		const db = new DatabaseSync(path.join(root, 'data/SQL/EMPTY.sqlite'));
		db.close();
		const summary = summarizeLeague(path.join(root, 'data/SQL/EMPTY.sqlite'), '2026-12-02');
		assert.equal(summary.emptyCatalog, true);
		assert.equal(summary.games, 0);
		assert.equal(summary.readiness.boxModel, false);
	});
});

describe('league readiness team-row pairing', () => {
	/**
	 * @description Writes a catalog whose seasons pair different shares of their finals.
	 * @param {string} name - File name inside the temporary `data/SQL` directory.
	 * @returns {DatabaseSync} Open database (caller closes).
	 */
	function createPairingDatabase(name) {
		const db = createDatabase(name);
		const insertGame = db.prepare('INSERT INTO games VALUES (?,?,?,?,?,?,?,?)');
		const insertTeam = db.prepare('INSERT INTO team_game_stats VALUES (?,?,?,?,?)');
		// 2024: every final paired, 2025: 19/20 paired (95%), 2026: 17/20 paired (85%).
		const seasons = [
			{ season: '2024', paired: 20 },
			{ season: '2025', paired: 19 },
			{ season: '2026', paired: 17 },
		];
		for (const { season, paired } of seasons) {
			for (let index = 0; index < 20; index += 1) {
				const gameId = `${season}-${index}`;
				insertGame.run(gameId, season, `${season}-06-01`, 'final', '1', '2', 80, 75);
				if (index < paired) {
					insertTeam.run(gameId, '1', season, 80, null);
					insertTeam.run(gameId, '2', season, 75, null);
				}
			}
		}
		return db;
	}

	it('counts a season usable at the 95% pairing rule and reports the unpaired finals', () => {
		const db = createPairingDatabase('PAIRING.sqlite');
		db.close();
		const summary = summarizeLeague(path.join(root, 'data/SQL/PAIRING.sqlite'), '2026-12-02');
		const season2025 = summary.seasons.find((entry) => entry.season === '2025');
		const season2026 = summary.seasons.find((entry) => entry.season === '2026');
		assert.equal(season2025.finalsWithBothTeamRows, 19);
		assert.equal(season2026.finalsWithBothTeamRows, 17);
		// 2024 and 2025 are usable; 2026 at 85% is not, so the league is still measurable.
		assert.equal(summary.usableSeasons, 2);
		assert.equal(summary.readiness.boxModel, true);
	});
});
