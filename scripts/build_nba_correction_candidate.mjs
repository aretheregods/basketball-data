#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildNbaCorrectionPlan } from '../src/analysis/nba-correction-candidate.mjs';

const scratchDirectory = path.resolve(process.argv[2] || '');
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const canonicalPath = path.join(projectRoot, 'data/SQL/NBA.sqlite');
const candidatePath = path.join(projectRoot, '../docs/analysis-audits/nba-2026-correction-candidate-v2.json');
const excludedGameIds = ['0012600059'];
const staleStatGameIds = ['0022600043', '0022600282', '0022600283', '0022600284', '0022600285', '0022600286'];
const season = '2026';

if (!scratchDirectory || !path.isAbsolute(scratchDirectory)) {
	console.error('Usage: node scripts/build_nba_correction_candidate.mjs <absolute-scratch-directory>');
	process.exitCode = 2;
} else {
	const audit = JSON.parse(await fs.readFile(path.join(scratchDirectory, 'audit.json'), 'utf8'));
	const sourceHashes = JSON.parse(await fs.readFile(path.join(scratchDirectory, 'source-hashes.json'), 'utf8'));
	if (audit.season !== season || audit.sourceBoxFiles !== 337 || audit.scratchTeamScoreMismatches !== 0 || sourceHashes.length !== 337) {
		throw new Error('Scratch rebuild does not match the reviewed 2026 NBA source audit preconditions');
	}
	const candidateDir = path.dirname(candidatePath);
	await fs.mkdir(candidateDir, { recursive: true });
	try {
		await fs.access(candidatePath);
		throw new Error(`Refusing to overwrite existing candidate ${candidatePath}`);
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}

	const current = new DatabaseSync(canonicalPath, { readOnly: true });
	const rebuilt = new DatabaseSync(path.join(scratchDirectory, 'NBA.sqlite'), { readOnly: true });
	try {
		const currentRows = {
			games: current.prepare('SELECT * FROM games WHERE competition_id=? AND season_id=?').all('nba', season),
			players: current.prepare('SELECT * FROM player_game_stats WHERE league=? AND season=?').all('nba', season),
			teams: current.prepare('SELECT * FROM team_game_stats WHERE league=? AND season=?').all('nba', season),
		};
		const rebuiltRows = {
			games: rebuilt.prepare('SELECT * FROM games WHERE competition_id=? AND season_id=?').all('nba', season),
			players: rebuilt.prepare('SELECT * FROM player_game_stats WHERE league=? AND season=?').all('nba', season),
			teams: rebuilt.prepare('SELECT * FROM team_game_stats WHERE league=? AND season=?').all('nba', season),
		};
		const sourceGameIds = [];
		const sourceScoreConflicts = [];
		for (const source of sourceHashes) {
			const sourcePath = path.join(projectRoot, 'data/raw/nba', season, `${source.gameId}.json`);
			const bytes = await fs.readFile(sourcePath);
			const actualHash = crypto.createHash('sha256').update(bytes).digest('hex');
			if (actualHash !== source.sha256) throw new Error(`Raw box source hash changed for ${source.gameId}`);
			const box = JSON.parse(bytes.toString('utf8'));
			const game = rebuiltRows.games.find((row) => String(row.id) === String(source.gameId));
			const teamRows = rebuiltRows.teams.filter((row) => String(row.game_id) === String(source.gameId));
			const playerRows = rebuiltRows.players.filter((row) => String(row.game_id) === String(source.gameId));
			const playerPointsByTeam = new Map();
			for (const row of playerRows) playerPointsByTeam.set(String(row.team_id), (playerPointsByTeam.get(String(row.team_id)) || 0) + Number(row.pts || 0));
			const pointsAreComplete = teamRows.every((row) => row.pts != null && Number.isFinite(Number(row.pts)))
				&& playerRows.length > 0 && playerRows.every((row) => row.pts != null && Number.isFinite(Number(row.pts)));
			const coherent = game?.game_state === 'final'
				&& teamRows.length === 2
				&& pointsAreComplete
				&& Number(game.home_score) === Number(box.homeTeam.score)
				&& Number(game.away_score) === Number(box.awayTeam.score);
			const teamAndPlayerPointsMatch = teamRows.length === 2 && teamRows.every((row) => Number(row.pts) === playerPointsByTeam.get(String(row.team_id)));
			const gameAndTeamPointsMatch = teamRows.length === 2
				&& teamRows.every((row) => Number(row.pts) === Number(String(row.team_id) === String(game?.home_team_id) ? game?.home_score : game?.away_score));
			if (coherent && teamAndPlayerPointsMatch && gameAndTeamPointsMatch) sourceGameIds.push(String(source.gameId));
			else sourceScoreConflicts.push(String(source.gameId));
		}
		for (const id of staleStatGameIds) {
			if (!sourceGameIds.includes(id)) throw new Error(`Stale-stat game ${id} did not pass score/source coherence checks`);
		}
		if (sourceScoreConflicts.length !== 1 || sourceScoreConflicts[0] !== excludedGameIds[0]) {
			throw new Error(`Expected only quarantined source conflict ${excludedGameIds[0]}; found ${sourceScoreConflicts.join(',')}`);
		}
		const plan = buildNbaCorrectionPlan({ current: currentRows, rebuilt: rebuiltRows, sourceGameIds, staleStatGameIds, excludedGameIds });
		const canonicalBytes = await fs.readFile(canonicalPath);
		const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nba-2026-correction-stage-'));
		const stagePath = path.join(stageDir, 'NBA.sqlite');
		await fs.copyFile(canonicalPath, stagePath);
		const walPath = `${canonicalPath}-wal`;
		try {
			const walStat = await fs.stat(walPath);
			if (walStat.size !== 0) throw new Error('Canonical NBA WAL is non-empty; refusing an inconsistent file-copy stage');
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}
		const staged = new DatabaseSync(stagePath);
		const update = (table, keyFields, operation) => {
			const fields = Object.keys(operation.values);
			const whereFields = Object.keys(operation.key);
			const sql = `UPDATE ${table} SET ${fields.map((field) => `${field}=?`).join(',')} WHERE ${whereFields.map((field) => `${field}=?`).join(' AND ')}`;
			const result = staged.prepare(sql).run(...fields.map((field) => operation.values[field]), ...whereFields.map((field) => operation.key[field]));
			if (Number(result.changes) !== 1) throw new Error(`Expected one updated ${table} row, got ${result.changes}`);
		};
		try {
			staged.exec('BEGIN IMMEDIATE');
			for (const operation of plan.games) update('games', ['id'], operation);
			for (const operation of plan.players) update('player_game_stats', ['game_id', 'team_id', 'player_id'], operation);
			for (const operation of plan.teams) update('team_game_stats', ['game_id', 'team_id'], operation);
			for (const operation of plan.playerDeletes) {
				const result = staged.prepare('DELETE FROM player_game_stats WHERE game_id=? AND team_id=? AND player_id=?')
					.run(operation.key.game_id, operation.key.team_id, operation.key.player_id);
				if (Number(result.changes) !== 1) throw new Error('Expected one stale player row deletion');
			}
			staged.exec('COMMIT');
		} catch (error) {
			try { staged.exec('ROLLBACK'); } catch {}
			throw error;
		}

		const excludedBefore = current.prepare('SELECT * FROM games WHERE id=?').get(excludedGameIds[0]);
		const excludedAfter = staged.prepare('SELECT * FROM games WHERE id=?').get(excludedGameIds[0]);
		if (JSON.stringify(excludedBefore) !== JSON.stringify(excludedAfter)) throw new Error('Quarantined game was changed by staging');
		const stageIntegrity = staged.prepare('PRAGMA integrity_check').get().integrity_check;
		if (stageIntegrity !== 'ok') throw new Error(`Staged database integrity check failed: ${stageIntegrity}`);
		const stagedScoreMismatches = staged.prepare(`
			SELECT COUNT(*) AS count FROM games g
			WHERE g.competition_id='nba' AND g.season_id=? AND g.game_state='final'
			AND g.id IN (${sourceGameIds.map(() => '?').join(',')})
			AND ((SELECT SUM(t.pts) FROM team_game_stats t WHERE t.game_id=g.id AND CAST(t.team_id AS TEXT)=CAST(g.home_team_id AS TEXT)) IS NOT g.home_score
			  OR (SELECT SUM(t.pts) FROM team_game_stats t WHERE t.game_id=g.id AND CAST(t.team_id AS TEXT)=CAST(g.away_team_id AS TEXT)) IS NOT g.away_score
			  OR (SELECT SUM(p.pts) FROM player_game_stats p WHERE p.game_id=g.id AND CAST(p.team_id AS TEXT)=CAST(g.home_team_id AS TEXT)) IS NOT g.home_score
			  OR (SELECT SUM(p.pts) FROM player_game_stats p WHERE p.game_id=g.id AND CAST(p.team_id AS TEXT)=CAST(g.away_team_id AS TEXT)) IS NOT g.away_score)
		`).get(season, ...sourceGameIds).count;
		if (Number(stagedScoreMismatches) !== 0) throw new Error(`Staged candidate has ${stagedScoreMismatches} score-coherence failures`);
		staged.close();

		const candidate = {
			schemaVersion: 1,
			candidateId: 'nba-2026-verified-box-correction-v2',
			createdAt: new Date().toISOString(),
			status: 'staged-review',
			policy: 'Candidate is applied only to a disposable copy. It is not an instruction to update canonical NBA.sqlite or remote D1.',
			source: {
				competitionId: 'nba', season, rawBoxFiles: sourceHashes.length,
				canonicalDatabaseSha256: crypto.createHash('sha256').update(canonicalBytes).digest('hex'),
				sourceHashes,
			},
			preconditions: {
				scratchDatabaseTeamScoreMismatches: audit.scratchTeamScoreMismatches,
				scoreCoherentSourceGames: sourceGameIds.length,
				excludedSourceScoreConflicts: sourceScoreConflicts,
				staleStatGamesIncluded: staleStatGameIds,
				canonicalDatabaseModified: false,
			},
			operations: plan,
			staging: {
				databasePath: stagePath,
				integrityCheck: stageIntegrity,
				finalScoreCoherenceFailures: Number(stagedScoreMismatches),
				quarantinedGameUnchanged: true,
				canonicalDatabaseModified: false,
			},
		};
		await fs.writeFile(candidatePath, `${JSON.stringify(candidate, null, 2)}\n`, { flag: 'wx' });
		console.log(JSON.stringify({ candidateId: candidate.candidateId, candidatePath, stagePath,
			coherentGames: sourceGameIds.length, excludedSourceScoreConflicts: sourceScoreConflicts,
			operations: { games: plan.games.length, players: plan.players.length, teams: plan.teams.length, playerDeletes: plan.playerDeletes.length },
			integrityCheck: stageIntegrity, finalScoreCoherenceFailures: stagedScoreMismatches, canonicalDatabaseModified: false,
		}, null, 2));
	} finally {
		current.close();
		rebuilt.close();
	}
}
