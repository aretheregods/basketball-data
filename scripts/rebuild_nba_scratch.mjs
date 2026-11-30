#!/usr/bin/env node
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { compareRows } from '../src/analysis/scratch-reconciliation.mjs';
import { transformStage } from '../src/stages/2-transform.mjs';
import { initDatabase, loadStage } from '../src/stages/3-load.mjs';

const season = String(process.argv[2] || '').trim();
if (!/^\d{4}$/.test(season)) {
	console.error('Usage: node scripts/rebuild_nba_scratch.mjs <season>');
	process.exitCode = 2;
} else {
	const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	process.chdir(repositoryRoot);
	const sourceDirectory = path.join(repositoryRoot, 'data', 'raw', 'nba');
	const sourceSeasonDirectory = path.join(sourceDirectory, season);
	const canonicalPath = path.join(repositoryRoot, 'data', 'SQL', 'NBA.sqlite');
	const scratchDirectory = await fs.mkdtemp(path.join(os.tmpdir(), `sports-data-nba-${season}-`));
	try {
		const transformed = await transformStage('nba', season, {
			sourceDirectory,
			outputDirectory: path.join(scratchDirectory, 'transformed'),
		});

		// Schedule-only games can reference teams with no box rows in this season.
		// Copy only the small canonical reference set into the isolated scratch DB.
		const scratch = await initDatabase('nba', '', scratchDirectory);
		const canonical = new DatabaseSync(canonicalPath, { readOnly: true });
		try {
			const competition = canonical.prepare('SELECT id,name,type FROM competitions WHERE id=?').get('nba');
			if (!competition) throw new Error('Canonical NBA competition reference is missing');
			scratch.prepare('INSERT OR REPLACE INTO competitions(id,name,type) VALUES(?,?,?)').run(competition.id, competition.name, competition.type);
			const teams = canonical.prepare('SELECT id,canonical_name,country_code,abbreviation,primary_domestic_league_id FROM teams').all();
			const insertTeam = scratch.prepare('INSERT OR IGNORE INTO teams(id,canonical_name,country_code,abbreviation,primary_domestic_league_id) VALUES(?,?,?,?,?)');
			for (const team of teams) insertTeam.run(team.id, team.canonical_name, team.country_code, team.abbreviation, team.primary_domestic_league_id);
		} finally {
			canonical.close();
			scratch.close();
		}
		await loadStage('nba', season, transformed, { databaseDirectory: scratchDirectory });

		const rebuilt = await initDatabase('nba', '', scratchDirectory);
		const current = new DatabaseSync(canonicalPath, { readOnly: true });
		try {
			const rebuiltGames = rebuilt.prepare('SELECT * FROM games WHERE competition_id=? AND season_id=?').all('nba', season);
			const currentGames = current.prepare('SELECT * FROM games WHERE competition_id=? AND season_id=?').all('nba', season);
			const scratchTeamScoreMismatches = rebuilt.prepare(`
				SELECT COUNT(*) AS count FROM games g
				WHERE g.competition_id=? AND g.season_id=?
				AND g.game_state='final'
				AND ((SELECT SUM(t.pts) FROM team_game_stats t WHERE t.game_id=g.id AND t.team_id=g.home_team_id) IS NOT g.home_score
				  OR (SELECT SUM(t.pts) FROM team_game_stats t WHERE t.game_id=g.id AND t.team_id=g.away_team_id) IS NOT g.away_score)
			`).get('nba', season).count;
			const rebuiltPlayerRows = rebuilt.prepare('SELECT * FROM player_game_stats WHERE league=? AND season=?').all('nba', season);
			const currentPlayerRows = current.prepare('SELECT * FROM player_game_stats WHERE league=? AND season=?').all('nba', season);
			const rebuiltTeamRows = rebuilt.prepare('SELECT * FROM team_game_stats WHERE league=? AND season=?').all('nba', season);
			const currentTeamRows = current.prepare('SELECT * FROM team_game_stats WHERE league=? AND season=?').all('nba', season);
			const currentById = new Map(currentGames.map((game) => [String(game.id), game]));
			const rebuiltPlayerTotals = new Map(rebuilt.prepare('SELECT game_id,COUNT(*) AS rows,SUM(pts) AS points FROM player_game_stats WHERE league=? AND season=? GROUP BY game_id').all('nba', season).map((row) => [String(row.game_id), row]));
			const currentPlayerTotals = new Map(current.prepare('SELECT game_id,COUNT(*) AS rows,SUM(pts) AS points FROM player_game_stats WHERE league=? AND season=? GROUP BY game_id').all('nba', season).map((row) => [String(row.game_id), row]));
			const rebuiltTeamTotals = new Map(rebuilt.prepare('SELECT game_id,COUNT(*) AS rows,SUM(pts) AS points FROM team_game_stats WHERE league=? AND season=? GROUP BY game_id').all('nba', season).map((row) => [String(row.game_id), row]));
			const currentTeamTotals = new Map(current.prepare('SELECT game_id,COUNT(*) AS rows,SUM(pts) AS points FROM team_game_stats WHERE league=? AND season=? GROUP BY game_id').all('nba', season).map((row) => [String(row.game_id), row]));
			const sourceGames = [];
			for (const game of transformed.games) {
				const rawPath = path.join(sourceSeasonDirectory, `${game.id}.json`);
				try {
					const bytes = await fs.readFile(rawPath);
					sourceGames.push({ gameId: String(game.id), sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
				} catch {}
			}
			const differences = [];
			let clearedZeroPlaceholderGames = 0;
			for (const game of rebuiltGames) {
				const prior = currentById.get(String(game.id));
				if (!prior) {
					differences.push({ gameId: game.id, kind: 'missing-canonical-game' });
					continue;
				}
				const rebuiltPlayers = rebuiltPlayerTotals.get(String(game.id)) || { rows: 0, points: 0 };
				const oldPlayers = currentPlayerTotals.get(String(game.id)) || { rows: 0, points: 0 };
				const rebuiltTeams = rebuiltTeamTotals.get(String(game.id)) || { rows: 0, points: 0 };
				const oldTeams = currentTeamTotals.get(String(game.id)) || { rows: 0, points: 0 };
				const fields = {};
				for (const field of ['game_state', 'home_score', 'away_score']) {
					const clearsScheduledZero = field !== 'game_state' && game.game_state === 'scheduled' && game[field] === null && Number(prior[field]) === 0;
					if (clearsScheduledZero) { clearedZeroPlaceholderGames += field === 'home_score' ? 1 : 0; continue; }
					if (game[field] !== prior[field]) fields[field] = { current: prior[field], rebuilt: game[field] };
				}
				for (const field of ['rows', 'points']) {
					if (rebuiltPlayers[field] !== oldPlayers[field]) fields[`player_${field}`] = { current: oldPlayers[field], rebuilt: rebuiltPlayers[field] };
					if (rebuiltTeams[field] !== oldTeams[field]) fields[`team_${field}`] = { current: oldTeams[field], rebuilt: rebuiltTeams[field] };
				}
				if (Object.keys(fields).length) differences.push({ gameId: game.id, fields });
			}
			const sourceHashManifestPath = path.join(scratchDirectory, 'source-hashes.json');
			await fs.writeFile(sourceHashManifestPath, `${JSON.stringify(sourceGames, null, 2)}\n`);
			const rowDiff = {
				players: compareRows(currentPlayerRows, rebuiltPlayerRows, ['game_id', 'team_id', 'player_id']),
				teams: compareRows(currentTeamRows, rebuiltTeamRows, ['game_id', 'team_id']),
			};
			const rowDiffPath = path.join(scratchDirectory, 'row-diff.json');
			await fs.writeFile(rowDiffPath, `${JSON.stringify(rowDiff, null, 2)}\n`);
			const summary = {
				season, sourceDirectory, scratchDirectory,
				sourceBoxFiles: sourceGames.length,
				scheduleAndRebuiltGames: rebuiltGames.length,
				currentGames: currentGames.length,
				playerRows: rebuilt.prepare('SELECT COUNT(*) AS count FROM player_game_stats WHERE league=? AND season=?').get('nba', season).count,
				teamRows: rebuilt.prepare('SELECT COUNT(*) AS count FROM team_game_stats WHERE league=? AND season=?').get('nba', season).count,
				scratchTeamScoreMismatches,
				clearedScheduledZeroPlaceholderGames: clearedZeroPlaceholderGames,
				differences: { count: differences.length, kinds: differences.reduce((counts, item) => { const kind = item.kind || Object.keys(item.fields).join(','); counts[kind] = (counts[kind] || 0) + 1; return counts; }, {}), sample: differences.slice(0, 20) },
				rowDiff: {
					players: { added: rowDiff.players.added.length, removed: rowDiff.players.removed.length, changed: rowDiff.players.changed.length, fieldCounts: rowDiff.players.fieldCounts },
					teams: { added: rowDiff.teams.added.length, removed: rowDiff.teams.removed.length, changed: rowDiff.teams.changed.length, fieldCounts: rowDiff.teams.fieldCounts },
					path: rowDiffPath,
				},
				sourceHashCount: sourceGames.length,
				sourceHashManifestPath,
				canonicalDatabaseModified: false,
			};
			await fs.writeFile(path.join(scratchDirectory, 'audit.json'), `${JSON.stringify(summary, null, 2)}\n`);
			console.log(JSON.stringify(summary, null, 2));
		} finally {
			rebuilt.close();
			current.close();
		}
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
	}
}
