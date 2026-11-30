#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const season = String(process.argv[2] || '').trim();
if (!/^\d{4}$/.test(season)) {
	console.error('Usage: node scripts/build_bnxt_lifecycle_candidate.mjs <season-end-year>');
	process.exitCode = 2;
} else {
	const basketballDataRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const projectRoot = path.dirname(basketballDataRoot);
	const schedulePath = path.join(basketballDataRoot, 'data', 'raw', 'europe', `schedule_bnxt_${season}.json`);
	const scheduleBytes = await fs.readFile(schedulePath);
	const schedule = JSON.parse(scheduleBytes.toString('utf8'));
	const games = Array.isArray(schedule.games) ? schedule.games : [];
	const captureDirectory = path.join(basketballDataRoot, 'data', 'raw', 'provider-native-captures', schedule.providerCaptureId || '');
	const reconciliationPath = path.join(captureDirectory, `bnxt-${season}-schedule-reconciliation.json`);
	const reconciliation = JSON.parse(await fs.readFile(reconciliationPath, 'utf8'));
	const invalidStatusCount = games.filter((game) => game.status !== 'completed' || game.provider_status !== 'finished').length;
	const missingScoreCount = games.filter((game) => game.home_score === null || game.home_score === undefined
		|| game.away_score === null || game.away_score === undefined
		|| !Number.isFinite(Number(game.home_score)) || !Number.isFinite(Number(game.away_score))).length;
	const ids = games.map((game) => String(game.identifier || ''));
	const expectedCatalogExtras = season === '2026' ? [`N${season}_11185`] : [];
	const canonicalPath = path.join(basketballDataRoot, 'data', 'SQL', 'BNXT.sqlite');
	const canonical = new DatabaseSync(canonicalPath, { readOnly: true });
	let canonicalRows;
	try {
		canonicalRows = canonical.prepare('SELECT id, game_state, home_score, away_score FROM games WHERE competition_id=? AND season_id=?').all('bnxt', season);
	} finally {
		canonical.close();
	}
	const canonicalById = new Map(canonicalRows.map((row) => [String(row.id), row]));
	const canonicalScoreMismatches = games.filter((game) => {
		const existing = canonicalById.get(String(game.identifier));
		return !existing || Number(existing.home_score) !== Number(game.home_score) || Number(existing.away_score) !== Number(game.away_score);
	});
	const canonicalStateMismatchCount = games.filter((game) => canonicalById.get(String(game.identifier))?.game_state !== 'scheduled').length;
	if (invalidStatusCount || missingScoreCount || new Set(ids).size !== games.length || games.length === 0
		|| reconciliation.officialUniqueGameCount !== games.length || reconciliation.rawBoxFileCount !== games.length
		|| reconciliation.boxScoreComparisons?.mismatches !== 0 || reconciliation.conflictingDuplicateRecords?.length
		|| reconciliation.rawGamesMissingOfficialLifecycle?.length || reconciliation.officialGamesMissingRawBox?.length
		|| canonicalScoreMismatches.length || canonicalStateMismatchCount
		|| canonicalRows.length !== games.length + reconciliation.canonicalGamesMissingOfficialRecord.length
		|| JSON.stringify([...reconciliation.canonicalGamesMissingOfficialRecord].sort()) !== JSON.stringify(expectedCatalogExtras)) {
		throw new Error(`Refusing candidate generation: provider capture does not pass count, identity, lifecycle, or score reconciliation guards`);
	}
	const candidate = {
		schemaVersion: 1,
		createdAt: new Date().toISOString(),
		candidateId: `bnxt-${season}-provider-lifecycle-v1`,
		status: 'review-required',
		applicationPolicy: 'Do not apply directly to a canonical database. Apply only after data-owner review and an explicit staged migration.',
		competitionId: 'bnxt',
		season,
		source: {
			provider: 'BNXT Sportpress',
			url: schedule.source,
			capturedAt: schedule.retrievedAt,
			normalizedSchedule: path.relative(projectRoot, schedulePath),
			normalizedScheduleSha256: createHash('sha256').update(scheduleBytes).digest('hex'),
			providerCaptureDirectory: path.relative(projectRoot, captureDirectory),
			reconciliationReport: path.relative(projectRoot, reconciliationPath),
		},
		validation: {
			uniqueGameCount: games.length,
			allProviderStatusesFinished: invalidStatusCount === 0,
			allScoresPresent: missingScoreCount === 0,
			matchesRetainedBoxArchive: reconciliation.officialUniqueGameCount === reconciliation.rawBoxFileCount
				&& reconciliation.rawGamesMissingOfficialLifecycle.length === 0 && reconciliation.officialGamesMissingRawBox.length === 0,
			canonicalCurrentRowsAreScheduled: canonicalStateMismatchCount === 0,
			canonicalScoreMismatches: canonicalScoreMismatches.length,
			boxScoreMismatches: reconciliation.boxScoreComparisons.mismatches,
			canonicalExtraExcluded: expectedCatalogExtras,
		},
		operations: games.map((game) => ({
			gameId: game.identifier,
			currentState: 'scheduled',
			proposedState: 'final',
			homeScore: Number(game.home_score),
			awayScore: Number(game.away_score),
			providerStatus: game.provider_status,
		})),
		exclusions: {
			gameIds: expectedCatalogExtras,
			reason: 'Absent from the official season catalog and retained box archive; only a period-score summary is present.',
		},
	};
	const outDir = path.join(projectRoot, 'docs', 'analysis-audits');
	await fs.mkdir(outDir, { recursive: true });
	const outputPath = path.join(outDir, `${candidate.candidateId}.json`);
	try {
		const existing = JSON.parse(await fs.readFile(outputPath, 'utf8'));
		if (existing.application?.canonicalDatabaseUpdated === true) {
			throw new Error(`Refusing to overwrite already-applied candidate ${candidate.candidateId}; create a new version for further corrections`);
		}
	} catch (error) {
		if (error instanceof Error && error.message.startsWith('Refusing to overwrite already-applied candidate')) throw error;
	}
	await fs.writeFile(outputPath, `${JSON.stringify(candidate, null, 2)}\n`);
	console.log(JSON.stringify({ candidateId: candidate.candidateId, operations: candidate.operations.length, outputPath, canonicalDatabaseModified: false }, null, 2));
}
