#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { transformNblPbp } from '../src/scrapers/nbl/pbp/NblPbpTransformer.mjs';
import { normalizePbpTeamIdentities } from '../src/stages/2-transform.mjs';
import { auditNblPbpCandidateTransform } from './audit_nbl_pbp_candidate_transform.mjs';

function numeric(value) {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/** Verify the two exact recovered NBL sources against canonical schedule, roster, and box-score data. */
export async function verifyNblMissingPbpCandidate({ captureDirectory, databasePath }) {
	const manifest = JSON.parse(await fs.readFile(path.join(captureDirectory, 'manifest.json'), 'utf8'));
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const reports = [];
		const recoveredEvents = [];
		const recoveredStints = [];
		const recoveredArchives = [];
		for (const record of manifest.records) {
			const text = await fs.readFile(record.file, 'utf8');
			const digest = createHash('sha256').update(text).digest('hex');
			if (digest !== record.sha256) throw new Error(`NBL capture hash mismatch: ${record.gameId}`);
			const response = JSON.parse(text);
			const providerMatch = Array.isArray(response.data) ? response.data[0] : response.data;
			const game = db.prepare(`SELECT id,home_team_id,away_team_id,home_score,away_score
				FROM games WHERE id=? AND season_id='2026' AND game_state='final'`).get(record.gameId);
			if (!game) throw new Error(`Final canonical game missing: ${record.gameId}`);
			const roster = db.prepare('SELECT player_id,team_id,min FROM player_game_stats WHERE game_id=?').all(record.gameId);
			const raw = { source: 'rosetta_live', data: providerMatch };
			const transformed = transformNblPbp(String(game.id), raw, 'NBL2026');
			const teamMapping = normalizePbpTeamIdentities('nbl', raw,
				{ homeTeamId: game.home_team_id, awayTeamId: game.away_team_id }, transformed.events);
			recoveredEvents.push(...transformed.events);
			recoveredStints.push(...transformed.stints);
			recoveredArchives.push({ game_id: String(game.id), competition_id: 'nbl', source: 'rosetta_live',
				transform_version: 'stage2-v1', completeness: 'detailed', event_count: transformed.events.length,
				event_sha256: null, updated_at: manifest.capturedAt });
			const terminal = transformed.events.at(-1);
			const stintHome = transformed.stints.reduce((sum, row) => sum + (numeric(row.home_pts) || 0), 0);
			const stintAway = transformed.stints.reduce((sum, row) => sum + (numeric(row.away_pts) || 0), 0);
			const totalSeconds = transformed.stints.reduce((sum, row) => sum + Math.max(0, numeric(row.duration_seconds) || 0), 0);
			const exposure = new Map();
			let exactFiveSeconds = 0;
			for (const stint of transformed.stints) {
				const home = JSON.parse(stint.home_lineup_hash || '[]').map(String);
				const away = JSON.parse(stint.away_lineup_hash || '[]').map(String);
				const seconds = Math.max(0, numeric(stint.duration_seconds) || 0);
				const homeValid = home.length === 5 && new Set(home).size === 5 && home.every((id) => roster.some((player) => String(player.team_id) === String(game.home_team_id) && String(player.player_id) === id));
				const awayValid = away.length === 5 && new Set(away).size === 5 && away.every((id) => roster.some((player) => String(player.team_id) === String(game.away_team_id) && String(player.player_id) === id));
				if (homeValid && awayValid) {
					exactFiveSeconds += seconds;
					for (const id of [...home, ...away]) exposure.set(id, (exposure.get(id) || 0) + seconds);
				}
			}
			const attributedEvents = transformed.events.filter((event) => event.player_id !== null && event.player_id !== undefined && String(event.player_id).trim());
			const unresolvedActors = attributedEvents.filter((event) => !roster.some((player) => String(player.team_id) === String(event.team_id) && String(player.player_id) === String(event.player_id))).length;
			const regulationPeriods = [...new Set(transformed.events.map((event) => Number(event.period)).filter((period) => period <= 4))].length;
			const expectedSeconds = regulationPeriods * 600;
			const result = {
				gameId: String(game.id), captureSha256: digest, providerGameId: String(providerMatch.id),
				providerMediaId: String(providerMatch.external_media_id), eventRows: transformed.events.length,
				attributedEvents: attributedEvents.length, unresolvedActors, unmappedTeamEvents: teamMapping.unmappedCount,
				scoreMatches: numeric(terminal?.home_score) === Number(game.home_score) && numeric(terminal?.away_score) === Number(game.away_score),
				stintScoreMatches: stintHome === Number(game.home_score) && stintAway === Number(game.away_score),
				durationMatches: totalSeconds === expectedSeconds && expectedSeconds === 2400,
				expectedSeconds, totalSeconds, exactFiveSeconds,
				lineupCoveragePct: totalSeconds ? Number((100 * exactFiveSeconds / totalSeconds).toFixed(3)) : null,
				rosterPlayerRows: roster.length,
			};
			assertNblCandidateGameAccepted(result);
			reports.push(result);
		}
		return { auditVersion: 'nbl-exact-source-candidate-v1', capturedAt: manifest.capturedAt, games: reports,
			recoveredEvents, recoveredStints, recoveredArchives };
	} finally {
		db.close();
	}
}

/** Fail closed unless source identity, scores, duration, actors, and five-player lineups reconcile. */
export function assertNblCandidateGameAccepted(game) {
	const failures = [];
	if (game.unresolvedActors || game.unmappedTeamEvents) failures.push('unresolved actor/team identity');
	if (!game.scoreMatches || !game.stintScoreMatches) failures.push('final or stint score mismatch');
	if (!game.durationMatches || game.exactFiveSeconds !== game.expectedSeconds) failures.push('incomplete regulation/exact-five duration');
	if (failures.length) throw new Error(`NBL exact-source candidate rejected for ${game.gameId}: ${failures.join('; ')}`);
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const root = path.resolve(import.meta.dirname, '..');
	const captureDirectory = path.resolve(process.argv[2] || path.join(root, 'data/raw/nbl/pbp-source-audit/2026-11-29'));
	const databasePath = path.resolve(process.argv[3] || path.join(root, 'data/SQL/NBL.sqlite'));
	const baseCandidatePath = path.resolve(process.argv[4] || '/tmp/nbl-pbp-component-audit-v2/nbl/pbp/all/2026/transformed.json');
	const candidateOutput = '/tmp/nbl-pbp-source-gap-candidate-2026.json';
	const result = await verifyNblMissingPbpCandidate({ captureDirectory, databasePath });
	let combinedAudit = null;
	try {
		const baseCandidate = JSON.parse(await fs.readFile(baseCandidatePath, 'utf8'));
		const recoveredIds = new Set(result.games.map((game) => game.gameId));
		const merged = {
			events: [...(baseCandidate.events || []).filter((row) => !recoveredIds.has(String(row.game_id))), ...result.recoveredEvents],
			stints: [...(baseCandidate.stints || []).filter((row) => !recoveredIds.has(String(row.game_id))), ...result.recoveredStints],
			archives: [...(baseCandidate.archives || []).filter((row) => !recoveredIds.has(String(row.game_id))), ...result.recoveredArchives],
		};
		await fs.writeFile(candidateOutput, JSON.stringify(merged), 'utf8');
		combinedAudit = await auditNblPbpCandidateTransform(candidateOutput, databasePath, '2026');
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
	const output = '/tmp/nbl-missing-pbp-candidate-verification.json';
	const { recoveredEvents, recoveredStints, recoveredArchives, ...publicResult } = result;
	const reportResult = { ...publicResult, combinedAudit: combinedAudit ? {
		summary: combinedAudit.summary, failures: combinedAudit.failures,
		recoveredGames: combinedAudit.games.filter((game) => result.games.some((candidate) => candidate.gameId === game.gameId)),
	} : null, candidateOutput: combinedAudit ? candidateOutput : null };
	await fs.writeFile(output, JSON.stringify(reportResult, null, 2));
	console.log(JSON.stringify({ ...reportResult, report: output }, null, 2));
}
