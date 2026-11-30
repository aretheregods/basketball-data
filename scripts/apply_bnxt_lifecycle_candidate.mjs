#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const valueAfter = (flag) => {
	const index = args.indexOf(flag);
	return index < 0 ? null : args[index + 1] || null;
};
const apply = args.includes('--apply');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectRoot = path.dirname(root);
const candidatePath = path.resolve(valueAfter('--candidate') || path.join(projectRoot, 'docs', 'analysis-audits', 'bnxt-2026-provider-lifecycle-v1.json'));
const databasePath = path.resolve(valueAfter('--database') || path.join(root, 'data', 'SQL', 'BNXT.sqlite'));
const candidateBytes = await fs.readFile(candidatePath);
const candidateHash = createHash('sha256').update(candidateBytes).digest('hex');
const candidate = JSON.parse(candidateBytes.toString('utf8'));
if (candidate.status !== 'review-required' && candidate.status !== 'approved-for-local-application') {
	throw new Error(`Unsupported candidate status: ${candidate.status}`);
}
if (candidate.competitionId !== 'bnxt' || !candidate.validation?.allProviderStatusesFinished
	|| !candidate.validation?.allScoresPresent || !candidate.validation?.matchesRetainedBoxArchive
	|| !candidate.validation?.canonicalCurrentRowsAreScheduled || candidate.validation?.canonicalScoreMismatches !== 0
	|| candidate.validation?.boxScoreMismatches !== 0 || candidate.validation?.uniqueGameCount !== candidate.operations?.length) {
	throw new Error('Candidate validation fields do not satisfy lifecycle correction requirements');
}
if (new Set(candidate.operations.map((entry) => entry.gameId)).size !== candidate.operations.length
	|| candidate.operations.some((entry) => entry.currentState !== 'scheduled' || entry.proposedState !== 'final'
		|| entry.providerStatus !== 'finished' || !Number.isFinite(entry.homeScore) || !Number.isFinite(entry.awayScore))) {
	throw new Error('Candidate operations have duplicate IDs or invalid expected values');
}

const db = new DatabaseSync(databasePath, apply ? {} : { readOnly: true });
let backupPath = null;
try {
	const readGame = db.prepare('SELECT game_state, home_score, away_score FROM games WHERE id=? AND competition_id=? AND season_id=?');
	for (const operation of candidate.operations) {
		const current = readGame.get(operation.gameId, candidate.competitionId, candidate.season);
		if (!current || current.game_state !== operation.currentState
			|| Number(current.home_score) !== operation.homeScore || Number(current.away_score) !== operation.awayScore) {
			throw new Error(`Precondition mismatch for ${operation.gameId}; no rows were updated`);
		}
	}
	if (apply) {
		backupPath = path.join(os.tmpdir(), `BNXT-${candidate.season}-before-lifecycle-${Date.now()}.sqlite`);
		db.close();
		await fs.copyFile(databasePath, backupPath);
		const writable = new DatabaseSync(databasePath);
		try {
			writable.exec('BEGIN IMMEDIATE');
			const update = writable.prepare(`UPDATE games SET game_state='final'
				WHERE id=? AND competition_id=? AND season_id=? AND game_state='scheduled'
				AND home_score=? AND away_score=?`);
			for (const operation of candidate.operations) {
				const result = update.run(operation.gameId, candidate.competitionId, candidate.season,
					operation.homeScore, operation.awayScore);
				if (result.changes !== 1) throw new Error(`Guarded update affected ${result.changes} rows for ${operation.gameId}`);
			}
			const stateCounts = writable.prepare('SELECT game_state,COUNT(*) AS count FROM games WHERE competition_id=? AND season_id=? GROUP BY game_state').all(candidate.competitionId, candidate.season);
			const expectedFinal = candidate.operations.length;
			const actualFinal = stateCounts.find((row) => row.game_state === 'final')?.count || 0;
			const actualScheduled = stateCounts.find((row) => row.game_state === 'scheduled')?.count || 0;
			if (actualFinal !== expectedFinal || actualScheduled !== 1) throw new Error(`Postcondition failed: ${actualFinal} final, ${actualScheduled} scheduled`);
			writable.exec('COMMIT');
			console.log(JSON.stringify({ mode: 'apply', candidateId: candidate.candidateId, candidateSha256: candidateHash,
				updatedRows: expectedFinal, stateCounts, backupPath, databasePath }, null, 2));
		} catch (error) {
			try { writable.exec('ROLLBACK'); } catch {}
			throw error;
		} finally { writable.close(); }
	} else {
		const counts = db.prepare('SELECT game_state,COUNT(*) AS count FROM games WHERE competition_id=? AND season_id=? GROUP BY game_state').all(candidate.competitionId, candidate.season);
		console.log(JSON.stringify({ mode: 'dry-run', candidateId: candidate.candidateId, candidateSha256: candidateHash,
			validatedRows: candidate.operations.length, stateCountsBefore: counts, wouldUpdate: candidate.operations.length,
			canonicalDatabaseModified: false, databasePath }, null, 2));
	}
} finally {
	try { db.close(); } catch {}
}
