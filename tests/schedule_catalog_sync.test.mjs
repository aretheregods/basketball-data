import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { initDatabase } from '../src/stages/3-load.mjs';
import { transformStage } from '../src/stages/2-transform.mjs';
import { resolveSupportedEuropeanLeagueIds, syncStage } from '../src/stages/4-sync.mjs';
import { buildScheduleCatalogSync, readScheduleCatalog, readScheduleSourceMetadata, resolveD1DatabaseName } from '../src/stages/schedule-catalog-sync.mjs';
import { EUROPE_LEAGUE_REGISTRY } from '../src/db/europe_league_registry.mjs';

const catalog = {
	competitions: [{ id: 'nba', name: 'National Basketball Association', type: 'league' }],
	teams: [
		{ id: '1610612764', canonical_name: 'Washington Wizards', country_code: 'US', primary_domestic_league_id: 'nba', abbreviation: 'WAS' },
		{ id: '1610612738', canonical_name: 'Boston Celtics', country_code: 'US', primary_domestic_league_id: 'acb', abbreviation: 'BOS' },
	],
	games: [
		{
			id: '0022600053', competition_id: 'nba', season_id: '2026', game_date: '2026-11-24',
			home_team_id: '1610612764', away_team_id: '1610612738', home_score: 0, away_score: 0,
			event_type: 'league_game', event_name: 'Emirates NBA Cup', is_special_event: 1, scheduled_start: '2026-11-25T01:00:00.000Z',
		},
		{
			id: 'unknown-game', competition_id: 'nba', season_id: '2026', game_date: '2026-11-25',
			home_team_id: 'missing-team', away_team_id: '1610612738', home_score: null, away_score: null,
		},
	],
};

test('schedule catalog upserts canonical rows idempotently and preserves Worker-owned game state', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(`
			PRAGMA foreign_keys=ON;
			CREATE TABLE competitions(id TEXT PRIMARY KEY,name TEXT NOT NULL,type TEXT NOT NULL);
			CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT NOT NULL,country_code TEXT NOT NULL,primary_domestic_league_id TEXT REFERENCES competitions(id),abbreviation TEXT);
			CREATE TABLE games(
				id TEXT PRIMARY KEY,competition_id TEXT NOT NULL REFERENCES competitions(id),season_id TEXT NOT NULL,
				game_date TEXT NOT NULL,home_team_id TEXT NOT NULL REFERENCES teams(id),away_team_id TEXT NOT NULL REFERENCES teams(id),
				home_score INTEGER,away_score INTEGER,event_type TEXT NOT NULL,event_name TEXT,is_special_event INTEGER NOT NULL,
				scheduled_start TEXT,game_state TEXT,game_status TEXT,game_period INTEGER,game_clock TEXT,score_updated_at TEXT,source TEXT
			);
			INSERT INTO competitions VALUES ('nba','NBA','league');
			INSERT INTO teams VALUES ('1610612764','Washington Wizards','US','nba','WAS');
			INSERT INTO teams VALUES ('1610612738','Boston Celtics','US','nba','BOS');
			INSERT INTO games VALUES ('0022600053','nba','2026','2026-11-23','1610612764','1610612738',114,129,'league_game',NULL,0,'2026-11-25T01:00:00Z','live','Q4',4,'00:50','2026-11-25T03:38:00Z','nba');
		`);
		const batch = buildScheduleCatalogSync(catalog);
		assert.equal(batch.counts.games, 1);
		assert.equal(batch.counts.skippedGames, 1);
		assert.equal(batch.counts.teams, 2);
		assert.equal(batch.counts.competitions, 2);
		db.exec(batch.sql);
		db.exec(batch.sql);
		const incompleteRefresh = buildScheduleCatalogSync({
			...catalog,
			teams: catalog.teams.map((team) => ({ ...team, abbreviation: null })),
			games: catalog.games.map((row) => ({ ...row, scheduled_start: null })),
		});
		db.exec(incompleteRefresh.sql);
		const game = db.prepare('SELECT * FROM games WHERE id=?').get('0022600053');
		assert.equal(game.game_date, '2026-11-24');
		assert.equal(game.event_name, 'Emirates NBA Cup');
		assert.equal(game.home_score, 114);
		assert.equal(game.away_score, 129);
		assert.equal(game.game_state, 'live');
		assert.equal(game.game_period, 4);
		assert.equal(game.game_clock, '00:50');
		assert.equal(game.score_updated_at, '2026-11-25T03:38:00Z');
		assert.equal(game.source, 'nba');
		assert.equal(game.scheduled_start, '2026-11-25T01:00:00.000Z');
		assert.equal(db.prepare('SELECT abbreviation FROM teams WHERE id=?').get('1610612764').abbreviation, 'WAS');
		assert.equal(db.prepare('SELECT COUNT(*) AS count FROM games').get().count, 1);
		assert.equal(buildScheduleCatalogSync(catalog).sourceVersion, batch.sourceVersion);
	} finally {
		db.close();
	}
});

test('shared D1 catalog serves schedule-only team names, abbreviations, and UTC tip time', async () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
	const migrationDirectory = path.join(root, 'cloudflare/packages/data-model/migrations');
	const migrationFiles = (await fs.readdir(migrationDirectory)).filter((file) => file.endsWith('.sql')).sort();
	const db = new DatabaseSync(':memory:');
	try {
		for (const file of migrationFiles) db.exec(await fs.readFile(path.join(migrationDirectory, file), 'utf8'));
		const batch = buildScheduleCatalogSync({
			competitions: [{ id: 'nbl', name: 'National Basketball League', type: 'league' }],
			teams: [
				{ id: 'melbourne-united', canonical_name: 'Melbourne United', country_code: 'AU', primary_domestic_league_id: 'nbl', abbreviation: 'MEL' },
				{ id: 'sydney-kings', canonical_name: 'Sydney Kings', country_code: 'AU', primary_domestic_league_id: 'nbl', abbreviation: 'SYD' },
			],
			games: [{
				id: 'O2026_catalog-only', competition_id: 'nbl', season_id: '2026', game_date: '2026-10-01',
				home_team_id: 'melbourne-united', away_team_id: 'sydney-kings', home_score: null, away_score: null,
				event_type: 'league_game', event_name: null, is_special_event: 0, game_state: 'scheduled',
				scheduled_start: '2026-09-30T23:00:00.000Z',
			}],
		});
		db.exec(batch.sql);
		const game = db.prepare(`SELECT g.id,substr(g.game_date,1,10) AS date,
			COALESCE(h.team_name,ht.canonical_name) AS home_team,COALESCE(h.team_abbreviation,ht.abbreviation) AS home_abbreviation,
			COALESCE(a.team_name,at.canonical_name) AS away_team,COALESCE(a.team_abbreviation,at.abbreviation) AS away_abbreviation,
			g.scheduled_start,g.game_state FROM games g
			LEFT JOIN team_game_stats h ON h.game_id=g.id AND CAST(h.team_id AS TEXT)=CAST(g.home_team_id AS TEXT)
			LEFT JOIN team_game_stats a ON a.game_id=g.id AND CAST(a.team_id AS TEXT)=CAST(g.away_team_id AS TEXT)
			LEFT JOIN teams ht ON CAST(ht.id AS TEXT)=CAST(g.home_team_id AS TEXT)
			LEFT JOIN teams at ON CAST(at.id AS TEXT)=CAST(g.away_team_id AS TEXT)
			WHERE g.id=?`).get('O2026_catalog-only');
		assert.deepEqual({ ...game }, {
			id: 'O2026_catalog-only', date: '2026-10-01', home_team: 'Melbourne United', home_abbreviation: 'MEL',
			away_team: 'Sydney Kings', away_abbreviation: 'SYD', scheduled_start: '2026-09-30T23:00:00.000Z', game_state: 'scheduled',
		});
	} finally {
		db.close();
	}
});

test('NBA and WNBA service migration histories add the shared team abbreviation field', async () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
	for (const [service, migration] of [['nba', '0012_team_abbreviation.sql'], ['wnba', '0005_team_abbreviation.sql']]) {
		const db = new DatabaseSync(':memory:');
		try {
			db.exec('CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT NOT NULL,country_code TEXT NOT NULL,primary_domestic_league_id TEXT)');
			db.exec(await fs.readFile(path.join(root, 'cloudflare/services', service, 'migrations', migration), 'utf8'));
			assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('teams') WHERE name='abbreviation'").get(), `${service} migration adds abbreviation`);
		} finally {
			db.close();
		}
	}
});

test('WNBA cached schedule catalog retains dates, IDs, source teams, and postponed state', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wnba-schedule-catalog-'));
	const scheduleDir = path.join(root, 'data/raw/wnba');
	await fs.mkdir(scheduleDir, { recursive: true });
	await fs.writeFile(path.join(scheduleDir, 'schedule_2026.json'), JSON.stringify({
		leagueSchedule: { gameDates: [{ gameDate: '2026-04-25', games: [{
			gameId: '1012600001', gameDateEst: '2026-04-25T19:00:00Z', gameStatus: 3,
			homeTeam: { teamId: 1611661313, teamName: 'New York Liberty', score: 90 },
			awayTeam: { teamId: 1611661325, teamName: 'Indiana Fever', score: 88 },
		}, {
			gameId: '1022600183', gameDateTimeUTC: '2026-07-21T00:00:00Z', gameStatus: 3,
			postponedStatus: 'Y',
			homeTeam: { teamId: 1611661321, teamName: 'Dallas Wings', score: 98 },
			awayTeam: { teamId: 1611661313, teamName: 'New York Liberty', score: 99 },
		}]}] },
	}), 'utf8');
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(`CREATE TABLE competitions(id TEXT PRIMARY KEY,name TEXT,type TEXT);
			CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT,country_code TEXT,primary_domestic_league_id TEXT);
			CREATE TABLE games(id TEXT PRIMARY KEY,competition_id TEXT,season_id TEXT,game_date TEXT,home_team_id TEXT,away_team_id TEXT,home_score INTEGER,away_score INTEGER,event_type TEXT,event_name TEXT,is_special_event INTEGER,game_state TEXT,scheduled_start TEXT);`);
		const result = readScheduleCatalog(db, '2026', 'wnba', root);
		assert.equal(result.games.length, 2);
		assert.deepEqual({ ...result.games[0] }, {
			id: '1012600001', competition_id: 'wnba', season_id: 'WNBA2026', game_date: '2026-04-25',
			home_team_id: '1611661313', away_team_id: '1611661325', home_score: 90, away_score: 88,
			event_type: 'league_game', event_name: null, is_special_event: 0, game_state: 'final', scheduled_start: null,
		});
		assert.equal(result.games[1].id, '1022600183');
		assert.equal(result.games[1].game_state, 'final');
		assert.equal(result.games[1].home_score, 98);
		assert.deepEqual(result.teams.map(team => team.canonical_name).sort(), ['Dallas Wings', 'Indiana Fever', 'New York Liberty']);
		assert.equal(result.competitions[0].id, 'wnba');
	} finally {
		db.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('WNBA season transform retains official final status and schedules for catalog-only rows', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wnba-transform-catalog-'));
	const rawDir = path.join(root, 'data/raw/wnba/2099');
	await fs.mkdir(rawDir, { recursive: true });
	const originalCwd = process.cwd();
	try {
		await fs.writeFile(path.join(root, 'data/raw/wnba/schedule_2099.json'), JSON.stringify({
			leagueSchedule: { gameDates: [{ gameDate: '2099-05-01', games: [{
				gameId: '1019900001', gameDateTimeUTC: '2099-05-02T00:00:00Z', gameStatus: 3,
				gameStatusText: 'Final', homeTeam: { teamId: 1, teamName: 'Home', score: 80 },
				awayTeam: { teamId: 2, teamName: 'Away', score: 70 },
			}] }] },
		}), 'utf8');
		process.chdir(root);
		const transformed = await transformStage('wnba', '2099');
		assert.equal(transformed.games.length, 1);
		assert.equal(transformed.games[0].game_state, 'final');
		assert.equal(transformed.games[0].home_score, 80);
		assert.equal(transformed.games[0].scheduled_start, '2099-05-02T00:00:00Z');
	} finally {
		process.chdir(originalCwd);
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('WNBA catalog migration skips the legacy team-only schema without breaking its box-score tables', async () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec('CREATE TABLE teams(team_id INTEGER PRIMARY KEY, team_name TEXT); CREATE TABLE team_game_stats(game_id TEXT,team_id INTEGER,PRIMARY KEY(game_id,team_id));');
		const migration = await import('../src/db/migrations/04_create_wnba_catalog.mjs');
		migration.up(db, 'wnba');
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='games'").get().n, 0);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('teams') WHERE name='team_id'").get().n, 1);
	} finally {
		db.close();
	}
});

test('WNBA catalog migration includes state and scheduled-start fields', async () => {
	const db = new DatabaseSync(':memory:');
	try {
		const migration = await import('../src/db/migrations/04_create_wnba_catalog.mjs');
		migration.up(db, 'wnba');
		const columns = new Set(db.prepare('PRAGMA table_info(games)').all().map((column) => column.name));
		assert.ok(columns.has('game_state'));
		assert.ok(columns.has('scheduled_start'));
	} finally {
		db.close();
	}
});

test('local catalog reader filters by season and can fill missing team identity from box scores', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(`
			CREATE TABLE competitions(id TEXT PRIMARY KEY,name TEXT,type TEXT);
			CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT,country_code TEXT,primary_domestic_league_id TEXT);
			CREATE TABLE games(id TEXT PRIMARY KEY,competition_id TEXT,season_id TEXT,game_date TEXT,home_team_id TEXT,away_team_id TEXT,home_score INTEGER,away_score INTEGER,event_type TEXT,event_name TEXT,is_special_event INTEGER);
			CREATE TABLE team_game_stats(game_id TEXT,team_id INTEGER,team_name TEXT,team_abbreviation TEXT,league TEXT);
			INSERT INTO competitions VALUES ('nba','NBA','league');
			INSERT INTO teams VALUES ('1','Team One','US','nba');
			INSERT INTO games VALUES ('g1','nba','2026','2026-11-24','1','2',NULL,NULL,'league_game',NULL,0);
			INSERT INTO games VALUES ('g2','nba','2025','2025-11-24','1','2',NULL,NULL,'league_game',NULL,0);
			INSERT INTO team_game_stats VALUES ('old','2','Team Two','TWO','nba');
		`);
		const result = readScheduleCatalog(db, '2026');
		assert.equal(result.available, true);
		assert.equal(result.games.length, 1);
		assert.deepEqual(result.teams.map((team) => team.id).sort(), ['1', '2']);
		assert.equal(result.teams.find((team) => team.id === '2').canonical_name, 'Team Two');
	} finally {
		db.close();
	}
});

test('Korisliiga official schedule catalog includes all fixtures and preserves missing dates', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-korisliiga-schedule-'));
	const schedulePath = path.join(root, 'data/raw/europe/schedule_korisliiga_2026.json');
	const db = new DatabaseSync(':memory:');
	try {
		await fs.mkdir(path.dirname(schedulePath), { recursive: true });
		await fs.writeFile(schedulePath, JSON.stringify({
			teams: [
				{ public_id: 'team-a', name_en: 'KTP-Basket', code3_en: 'KTP' },
				{ public_id: 'team-b', name_en: 'Bisons Loimaa', code3_en: 'BIS' },
			],
			games: [
				{ game_public_id: 'dated', status: 'CONFIRMED', time: '2026-10-01T21:30:00Z', score_a: 87, score_b: 64, team_a_public_id: 'team-a', team_b_public_id: 'team-b' },
				{ game_public_id: 'undated', status: 'SCHEDULED', time: null, score_a: null, score_b: null, team_a_public_id: 'team-a', team_b_public_id: 'team-b' },
			],
		}));
		db.exec(`CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT,country_code TEXT,primary_domestic_league_id TEXT);
			CREATE TABLE games(id TEXT PRIMARY KEY,competition_id TEXT,season_id TEXT,game_date TEXT,home_team_id TEXT,away_team_id TEXT,home_score INTEGER,away_score INTEGER,event_type TEXT,event_name TEXT,is_special_event INTEGER);`);
		const result = readScheduleCatalog(db, '2026', 'finnish_korsiliiga', root);
		assert.equal(result.games.length, 1);
		assert.equal(result.teams.length, 2);
		assert.deepEqual(result.teams.map((team) => team.id).sort(), ['bisons-loimaa', 'ktp-basket']);
		assert.deepEqual(result.games.map((game) => [game.home_team_id, game.away_team_id]), [['ktp-basket', 'bisons-loimaa']]);
		assert.equal(result.games.some((game) => game.id === 'F2026_undated'), false);
		assert.equal(result.games.find((game) => game.id === 'F2026_dated').game_date, '2026-10-02');
		const batch = buildScheduleCatalogSync(result);
		assert.equal(batch.counts.games, 1);
		assert.equal(batch.counts.skippedGames, 0);
	} finally {
		db.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('NBA schedule catalog includes official upcoming fixtures and canonical IDs without fake live scores', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-nba-fixtures-'));
	const file = path.join(root, 'data/raw/nba/schedule_2026.json');
	const db = new DatabaseSync(':memory:');
	try {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, JSON.stringify({ leagueSchedule: { gameDates: [{ games: [{
			gameId: '0022600055',
			gameStatus: 1,
			gameDateEst: '2026-11-25T00:00:00Z',
			gameDateUTC: '2026-11-25T05:00:00Z',
			gameLabel: 'NBA Cup',
			gameSubtype: 'in-season',
			homeTeam: { teamId: 1610612755, teamCity: 'Philadelphia', teamName: '76ers', score: 0 },
			awayTeam: { teamId: 1610612748, teamCity: 'Miami', teamName: 'Heat', score: 0 },
		}] }] } }));
		db.exec(`
			PRAGMA foreign_keys=ON;
			CREATE TABLE competitions(id TEXT PRIMARY KEY,name TEXT NOT NULL,type TEXT NOT NULL);
			CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT NOT NULL,country_code TEXT NOT NULL,primary_domestic_league_id TEXT REFERENCES competitions(id),abbreviation TEXT);
			CREATE TABLE games(
				id TEXT PRIMARY KEY,competition_id TEXT NOT NULL REFERENCES competitions(id),season_id TEXT NOT NULL,
				game_date TEXT NOT NULL,home_team_id TEXT NOT NULL REFERENCES teams(id),away_team_id TEXT NOT NULL REFERENCES teams(id),
				home_score INTEGER,away_score INTEGER,event_type TEXT NOT NULL,event_name TEXT,is_special_event INTEGER NOT NULL,
				scheduled_start TEXT,game_state TEXT,game_status TEXT,game_period INTEGER,game_clock TEXT,score_updated_at TEXT,source TEXT
			);
			INSERT INTO competitions VALUES ('nba','NBA','league');
		`);

		const result = readScheduleCatalog(db, '2026', 'nba', root);
		assert.equal(result.games.length, 1);
		assert.deepEqual({ ...result.games[0] }, {
			id: '0022600055', competition_id: 'nba', season_id: '2026', game_date: '2026-11-25',
			home_team_id: '1610612755', away_team_id: '1610612748', home_score: null, away_score: null,
			event_type: 'league_game', event_name: 'NBA Cup', is_special_event: 1, game_state: 'scheduled', scheduled_start: '2026-11-25T05:00:00.000Z',
		});
		assert.deepEqual(result.teams.map((team) => team.canonical_name).sort(), ['Miami Heat', 'Philadelphia 76ers']);
		assert.equal(readScheduleCatalog(db, '2026', 'wnba', root).games.length, 0);
		const batch = buildScheduleCatalogSync(result);
		db.exec(batch.sql);
		const imported = db.prepare('SELECT id,home_score,away_score FROM games WHERE id=?').get('0022600055');
		assert.deepEqual({ ...imported }, { id: '0022600055', home_score: null, away_score: null });
	} finally {
		db.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('official NBA fixtures merge with a stale local catalog without replacing its finals', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-nba-merge-'));
	const file = path.join(root, 'data/raw/nba/schedule_2026.json');
	const db = new DatabaseSync(':memory:');
	try {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, JSON.stringify({ leagueSchedule: { gameDates: [{ games: [
			{ gameId: '0022600054', gameStatus: 3, gameDateEst: '2026-11-24T00:00:00Z', homeTeam: { teamId: 1, teamCity: 'Denver', teamName: 'Nuggets', score: 120 }, awayTeam: { teamId: 2, teamCity: 'Dallas', teamName: 'Mavericks', score: 111 } },
			{ gameId: '0022600055', gameStatus: 2, gameDateEst: '2026-11-25T00:00:00Z', homeTeam: { teamId: 3, teamCity: 'Philadelphia', teamName: '76ers', score: 90 }, awayTeam: { teamId: 4, teamCity: 'Miami', teamName: 'Heat', score: 81 } },
		] }] } }));
		db.exec(`
			CREATE TABLE competitions(id TEXT PRIMARY KEY,name TEXT,type TEXT);
			CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT,country_code TEXT,primary_domestic_league_id TEXT);
			CREATE TABLE games(id TEXT PRIMARY KEY,competition_id TEXT,season_id TEXT,game_date TEXT,home_team_id TEXT,away_team_id TEXT,home_score INTEGER,away_score INTEGER,event_type TEXT,event_name TEXT,is_special_event INTEGER);
			INSERT INTO competitions VALUES ('nba','NBA','league');
			INSERT INTO teams VALUES ('1','Denver Nuggets','US','nba');
			INSERT INTO teams VALUES ('2','Dallas Mavericks','US','nba');
			INSERT INTO games VALUES ('0022600054','nba','2026','2026-11-24','1','2',120,111,'league_game',NULL,0);
		`);
		const result = readScheduleCatalog(db, '2026', 'nba', root);
		assert.deepEqual(result.games.map((game) => game.id).sort(), ['0022600054', '0022600055']);
		assert.deepEqual(result.games.find((game) => game.id === '0022600055'), {
			id: '0022600055', competition_id: 'nba', season_id: '2026', game_date: '2026-11-25',
			home_team_id: '3', away_team_id: '4', home_score: null, away_score: null,
			event_type: 'league_game', event_name: null, is_special_event: 0, game_state: 'scheduled', scheduled_start: null,
		});
		assert.deepEqual(result.teams.map((team) => team.id).sort(), ['1', '2', '3', '4']);
	} finally {
		db.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('NBA schedule catalog keeps compatibility with the legacy lscd source shape', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-nba-legacy-schedule-'));
	const file = path.join(root, 'data/raw/nba/schedule_2026.json');
	const db = new DatabaseSync(':memory:');
	try {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, JSON.stringify({ lscd: [{ mscd: { g: [{
			gid: '0022600056',
			gdte: '2026-11-26',
			gameStatus: 1,
			h: { tid: 1610612766, tc: 'Charlotte', tn: 'Hornets', s: 0 },
			v: { tid: 1610612741, tc: 'Chicago', tn: 'Bulls', s: 0 },
		}] } }] }));
		db.exec(`
			CREATE TABLE competitions(id TEXT PRIMARY KEY,name TEXT,type TEXT);
			CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT,country_code TEXT,primary_domestic_league_id TEXT);
			CREATE TABLE games(id TEXT PRIMARY KEY,competition_id TEXT,season_id TEXT,game_date TEXT,home_team_id TEXT,away_team_id TEXT,home_score INTEGER,away_score INTEGER,event_type TEXT,event_name TEXT,is_special_event INTEGER);
			INSERT INTO competitions VALUES ('nba','NBA','league');
		`);
		const result = readScheduleCatalog(db, '2026', 'nba', root);
		assert.deepEqual({ ...result.games[0] }, {
			id: '0022600056', competition_id: 'nba', season_id: '2026', game_date: '2026-11-26',
			home_team_id: '1610612766', away_team_id: '1610612741', home_score: null, away_score: null,
			event_type: 'league_game', event_name: null, is_special_event: 0, game_state: 'scheduled', scheduled_start: null,
		});
	} finally {
		db.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('league D1 target map supports per-service routing and explicit legacy overrides', () => {
	const prior = process.env.D1_DATABASE_NAME;
	delete process.env.D1_DATABASE_NAME;
	try {
		assert.equal(resolveD1DatabaseName('nba', undefined), 'sports-data-nba');
		assert.equal(resolveD1DatabaseName('finnish_korsiliiga', undefined), 'sports-data-finnish-korisliiga');
		assert.equal(resolveD1DatabaseName('korisliiga', undefined), 'sports-data-finnish-korisliiga');
		assert.equal(resolveD1DatabaseName('nba', 'isolated-test-db'), 'isolated-test-db');
	} finally {
		if (prior === undefined) delete process.env.D1_DATABASE_NAME;
		else process.env.D1_DATABASE_NAME = prior;
	}
});

test('all supported ETL league IDs route to their dedicated D1 without legacy fallback', async () => {
	const registryPath = new URL('../../cloudflare/packages/contracts/src/league-registry.json', import.meta.url);
	const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
	const targets = JSON.parse(await fs.readFile(new URL('../config/d1_targets.json', import.meta.url), 'utf8')).targets;
	const runnerSource = await fs.readFile(new URL('../run.js', import.meta.url), 'utf8');
	for (const league of registry) {
		assert.ok(league.timezone && league.datePolicy && league.tipTimePolicy, `${league.code} must state its date/time policy`);
		assert.ok(['calendar_year', 'cross_calendar'].includes(league.seasonModel), `${league.code} season model must be explicit`);
		assert.ok(['provisional', 'verified'].includes(league.mappingStatus), `${league.code} mapping status must be explicit`);
		const wranglerConfig = await fs.readFile(new URL(`../../${league.worker}`, import.meta.url), 'utf8');
		const workerEntry = await fs.readFile(new URL(`../../${league.worker.replace('/wrangler.jsonc', '/src/index.ts')}`, import.meta.url), 'utf8');
		assert.match(wranglerConfig, new RegExp(`"database_name":\\s*"${league.d1}"`), `${league.code} D1 binding must match registry`);
		assert.ok(runnerSource.includes(`${league.etlRunner}:`), `${league.code} ETL runner must exist in run.js`);
		if (league.etlRunner === 'europe') {
			const etlLeague = EUROPE_LEAGUE_REGISTRY[league.etlLeagueIds[0]];
			assert.ok(etlLeague, `${league.code} must have a European ETL league registry entry`);
			for (const competitionId of league.competitionIds) {
				assert.ok(etlLeague.competitions.includes(competitionId), `${league.code} ETL registry must route ${competitionId}`);
			}
		}
		for (const competitionId of league.competitionIds) {
			assert.ok(workerEntry.includes(`"${competitionId}"`), `${league.code} Worker must query ${competitionId}`);
		}
		for (const etlLeagueId of league.etlLeagueIds) {
			assert.equal(targets[etlLeagueId], league.d1, `${etlLeagueId} ETL target must match registry`);
			assert.equal(
				resolveD1DatabaseName(etlLeagueId, undefined),
				league.d1,
				`${league.code}/${etlLeagueId} must route to its dedicated D1`,
			);
		}
	}
	assert.equal(registry.length, 9);
	assert.equal(new Set(registry.map((league) => league.d1)).size, registry.length, 'every league must have an isolated D1');
});

test('European Stage 4 selection is limited to supported API competitions', async () => {
	assert.deepEqual(await resolveSupportedEuropeanLeagueIds(undefined), ['euroleague']);
	assert.deepEqual(
		(await resolveSupportedEuropeanLeagueIds('all')).sort(),
		['bnxt', 'eurocup', 'euroleague', 'finnish_korsiliiga'],
	);
	assert.deepEqual(await resolveSupportedEuropeanLeagueIds('korisliiga'), ['finnish_korsiliiga']);
	await assert.rejects(resolveSupportedEuropeanLeagueIds('acb'), /No API-supported European league/);
	await assert.rejects(syncStage('acb', '2026', { local: true }), /No dedicated D1 target/);
});

test('schedule source metadata reports provider timestamp and version when available', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-schedule-meta-'));
	try {
		const file = path.join(root, 'data/raw/nba/schedule_2026.json');
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, JSON.stringify({ meta: { time: '2026-11-24T08:58:50.585Z', version: 1, request: 'official-schedule' } }));
		assert.deepEqual(readScheduleSourceMetadata('nba', '2026', root), {
			file: 'data/raw/nba/schedule_2026.json',
			sourceTimestamp: '2026-11-24T08:58:50.585Z',
			providerVersion: '1',
			request: 'official-schedule',
		});
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('Stage 4 dry run exports a season catalog for its mapped service without touching live fields', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'basketball-data-catalog-sync-'));
	const databaseDirectory = path.join(root, 'sqlite');
	const tempDirectory = path.join(root, 'sql');
	const db = await initDatabase('nba', '', databaseDirectory);
	try {
		db.prepare('INSERT INTO competitions(id,name,type) VALUES(?,?,?)').run('nba', 'NBA', 'league');
		for (const [id, name] of [['1', 'Home Team'], ['2', 'Away Team']]) {
			db.prepare('INSERT INTO teams(id,canonical_name,country_code,primary_domestic_league_id) VALUES(?,?,?,?)')
				.run(id, name, 'US', 'nba');
		}
		db.prepare(`INSERT INTO games(id,competition_id,season_id,game_date,home_team_id,away_team_id,home_score,away_score)
			VALUES(?,?,?,?,?,?,?,?)`).run('0022600053', 'nba', '2026', '2026-11-24', '1', '2', 0, 0);
	} finally {
		db.close();
	}

	try {
		await syncStage('nba', '2026', {
			databaseName: 'sports-data-nba', databaseDirectory, tempDirectory, scheduleRoot: root,
		});
		const files = await fs.readdir(tempDirectory);
		assert.equal(files.length, 3);
		const sqlFile = files.find((file) => file.endsWith('.sql'));
		const manifestFile = files.find((file) => file.endsWith('.manifest.json'));
		assert.match(sqlFile, /^temp_delta_nba_2026_.*\.sql$/);
		const sql = await fs.readFile(path.join(tempDirectory, sqlFile), 'utf8');
		const manifest = JSON.parse(await fs.readFile(path.join(tempDirectory, manifestFile), 'utf8'));
		assert.equal(manifest.databaseName, 'sports-data-nba');
		assert.equal(manifest.targetMode, 'artifact_only');
		assert.equal(manifest.counts.games, 1);
		assert.equal(manifest.importBatch.schemaVersion, '1.0');
		assert.equal(manifest.importBatch.counts.games, 1);
		assert.deepEqual(manifest.importBatch.chunks.map((chunk) => chunk.recordType).sort(), ['competitions', 'games', 'teams']);
		assert.equal(manifest.artifactSha256, createHash('sha256').update(sql).digest('hex'));
		assert.match(sql, /INSERT INTO games .*0022600053/s);
		const gameStatement = sql.slice(sql.indexOf('INSERT INTO games'));
		const conflictUpdate = gameStatement.split('ON CONFLICT(id) DO UPDATE SET')[1];
		assert.ok(conflictUpdate);
		assert.doesNotMatch(conflictUpdate, /home_score|away_score|game_period|game_clock/);
		assert.match(conflictUpdate, /CASE WHEN excluded\.game_state='final' THEN 'final' ELSE games\.game_state END/);
		const d1 = new DatabaseSync(':memory:');
		try {
			d1.exec(`
				PRAGMA foreign_keys=ON;
				CREATE TABLE competitions(id TEXT PRIMARY KEY,name TEXT NOT NULL,type TEXT NOT NULL);
				CREATE TABLE teams(id TEXT PRIMARY KEY,canonical_name TEXT NOT NULL,country_code TEXT NOT NULL,primary_domestic_league_id TEXT REFERENCES competitions(id),abbreviation TEXT);
				CREATE TABLE games(id TEXT PRIMARY KEY,competition_id TEXT NOT NULL REFERENCES competitions(id),season_id TEXT NOT NULL,
					game_date TEXT NOT NULL,home_team_id TEXT NOT NULL REFERENCES teams(id),away_team_id TEXT NOT NULL REFERENCES teams(id),
					home_score INTEGER,away_score INTEGER,event_type TEXT NOT NULL,event_name TEXT,is_special_event INTEGER NOT NULL DEFAULT 0,
					scheduled_start TEXT,game_state TEXT,game_status TEXT,game_period INTEGER,game_clock TEXT,score_updated_at TEXT,source TEXT);
			`);
			d1.exec(sql);
			d1.exec(sql);
			const imported = d1.prepare('SELECT id,home_score,away_score,game_state FROM games WHERE id=?').get('0022600053');
			assert.deepEqual({ ...imported }, { id: '0022600053', home_score: 0, away_score: 0, game_state: 'scheduled' });
			assert.equal(d1.prepare('SELECT COUNT(*) AS count FROM teams').get().count, 2);
		} finally {
			d1.close();
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
