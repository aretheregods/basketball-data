#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { compareRows } from '../src/analysis/scratch-reconciliation.mjs';
import { EUROPE_LEAGUE_REGISTRY } from '../src/db/europe_league_registry.mjs';
import { transformEurope } from '../src/scrapers/europe/europe_transform.mjs';
import { initDatabase, loadStage } from '../src/stages/3-load.mjs';

const [competitionArg, seasonArg] = process.argv.slice(2);
const competition = String(competitionArg || '').trim().toLowerCase();
const season = String(seasonArg || '').trim();
if (!competition || !/^\d{4}$/.test(season)) {
	console.error('Usage: node scripts/rebuild_europe_scratch.mjs <competition> <season>');
	process.exitCode = 2;
} else {
	const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const sourceDirectory = path.join(repositoryRoot, 'data', 'raw', 'europe', season);
	const scratchDirectory = await fs.mkdtemp(path.join(os.tmpdir(), `sports-data-${competition}-${season}-`));
	try {
		const leagueConfig = EUROPE_LEAGUE_REGISTRY[competition];
		if (!leagueConfig) throw new Error(`Unknown Europe competition: ${competition}`);
		const canonicalFile = `${path.basename(leagueConfig.dbFile, '.sqlite').toUpperCase()}.sqlite`;
		const canonicalPath = path.join(repositoryRoot, 'data', 'SQL', canonicalFile);
		let scheduleOptions = {};
		try {
			const schedulePath = path.join(repositoryRoot, 'data', 'raw', 'europe', `schedule_${competition}_${season}.json`);
			scheduleOptions = { schedules: [JSON.parse(await fs.readFile(schedulePath, 'utf8'))] };
		} catch {
			// Scratch rebuild remains useful for box-only review when no schedule snapshot exists.
		}
		const transformed = await transformEurope(sourceDirectory, season, { competitions: [competition], ...scheduleOptions });
		await loadStage('europe', season, transformed, { databaseDirectory: scratchDirectory });

		const db = await initDatabase('europe', competition, scratchDirectory);
		const canonical = new DatabaseSync(canonicalPath, { readOnly: true });
		try {
			const summary = db.prepare(`
				SELECT COUNT(*) AS games,
				       SUM(CASE WHEN game_state='unknown' THEN 1 ELSE 0 END) AS unknown_state,
				       SUM(CASE WHEN game_state='final' THEN 1 ELSE 0 END) AS final_state,
				       SUM(CASE WHEN game_state='live' THEN 1 ELSE 0 END) AS live_state,
				       SUM(CASE WHEN home_score IS NOT NULL AND away_score IS NOT NULL THEN 1 ELSE 0 END) AS games_with_score_pair
				FROM games WHERE competition_id=? AND season_id=?
			`).get(competition, season);
			const playerRows = db.prepare('SELECT COUNT(*) AS count FROM player_game_stats WHERE season=?').get(season).count;
			const teamRows = db.prepare('SELECT COUNT(*) AS count FROM team_game_stats WHERE season=?').get(season).count;
			const teamScoreMismatches = db.prepare(`
				SELECT COUNT(*) AS count FROM games g
				WHERE g.competition_id=? AND g.season_id=?
				AND ((SELECT SUM(t.pts) FROM team_game_stats t WHERE t.game_id=g.id AND t.team_id=g.home_team_id) IS NOT g.home_score
				  OR (SELECT SUM(t.pts) FROM team_game_stats t WHERE t.game_id=g.id AND t.team_id=g.away_team_id) IS NOT g.away_score)
			`).get(competition, season).count;
			const scratchGames = db.prepare('SELECT * FROM games WHERE competition_id=? AND season_id=?').all(competition, season);
			const canonicalGames = canonical.prepare('SELECT * FROM games WHERE competition_id=? AND season_id=?').all(competition, season);
			const scratchPlayers = db.prepare('SELECT * FROM player_game_stats WHERE season=?').all(season);
			const canonicalPlayers = canonical.prepare('SELECT * FROM player_game_stats WHERE season=?').all(season);
			const scratchTeams = db.prepare('SELECT * FROM team_game_stats WHERE season=?').all(season);
			const canonicalTeams = canonical.prepare('SELECT * FROM team_game_stats WHERE season=?').all(season);
			const rowDiff = {
				games: compareRows(canonicalGames, scratchGames, ['id']),
				players: compareRows(canonicalPlayers, scratchPlayers, ['game_id', 'team_id', 'player_id']),
				teams: compareRows(canonicalTeams, scratchTeams, ['game_id', 'team_id']),
			};
			const sourceHashes = [];
			for (const game of transformed.europe_games) {
				const bytes = await fs.readFile(path.join(sourceDirectory, `${game.id}.json`));
				sourceHashes.push({ gameId: game.id, sha256: (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex') });
			}
			const rowDiffPath = path.join(scratchDirectory, 'row-diff.json');
			const sourceHashManifestPath = path.join(scratchDirectory, 'source-hashes.json');
			await fs.writeFile(rowDiffPath, `${JSON.stringify(rowDiff, null, 2)}\n`);
			await fs.writeFile(sourceHashManifestPath, `${JSON.stringify(sourceHashes, null, 2)}\n`);
			console.log(JSON.stringify({
				competition, season, sourceDirectory, scratchDirectory,
				transformedGames: transformed.europe_games.length,
				database: {
					...summary, playerRows, teamRows, teamScoreMismatches,
					canonicalDatabase: canonicalPath,
					rowDiff: {
						games: { added: rowDiff.games.added.length, removed: rowDiff.games.removed.length, changed: rowDiff.games.changed.length, fields: rowDiff.games.fieldCounts },
						players: { added: rowDiff.players.added.length, removed: rowDiff.players.removed.length, changed: rowDiff.players.changed.length, fields: rowDiff.players.fieldCounts },
						teams: { added: rowDiff.teams.added.length, removed: rowDiff.teams.removed.length, changed: rowDiff.teams.changed.length, fields: rowDiff.teams.fieldCounts },
						path: rowDiffPath,
					},
					sourceHashCount: sourceHashes.length,
					sourceHashManifestPath,
				},
				canonicalDatabaseModified: false,
			}, null, 2));
		} finally {
			canonical.close();
			db.close();
		}
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
	}
}
