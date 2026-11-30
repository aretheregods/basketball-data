#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { BnxtScraper } from '../src/scrapers/europe/BnxtScraper.mjs';
import { mapBnxtSportpressGame } from '../src/scrapers/europe/harvesters/BnxtSchedule.mjs';

const season = String(process.argv[2] || '').trim();
if (!/^\d{4}$/.test(season)) {
	console.error('Usage: node scripts/capture_bnxt_season_schedule.mjs <season-end-year>');
	process.exitCode = 2;
} else {
	const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const captureId = new Date().toISOString().replaceAll(':', '-');
	const captureRoot = path.join(repositoryRoot, 'data', 'raw', 'provider-native-captures', captureId);
	const leagueCaptureDirectory = path.join(captureRoot, 'bnxt', season);
	const manifest = {
		captureId,
		capturedAt: new Date().toISOString(),
		league: 'bnxt',
		season,
		seasonConvention: 'BNXT Sportpress season end year',
		purpose: 'Immutable official schedule/lifecycle capture for season catalog reconciliation; no canonical database writes.',
		entries: [],
	};
	const scraper = new BnxtScraper();
	const headers = {
		'X-Authorization': scraper.apiToken,
		'Content-Type': 'application/json',
		'X-Localization': 'en',
	};
	const failures = [];
	const requestJson = async (url, fileName) => {
		const capturedAt = new Date().toISOString();
		const relativePath = path.posix.join('bnxt', season, fileName);
		const response = await fetch(url, { headers });
		const body = await response.text();
		const digest = createHash('sha256').update(body).digest('hex');
		await fs.mkdir(leagueCaptureDirectory, { recursive: true });
		await fs.writeFile(path.join(captureRoot, relativePath), body);
		manifest.entries.push({
			league: 'bnxt', season, label: fileName.replace(/\.json$/, ''), url,
			capturedAt, status: response.status, contentType: response.headers.get('content-type'),
			path: relativePath, bytes: Buffer.byteLength(body), sha256: digest,
		});
		if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
		try { return JSON.parse(body); }
		catch { throw new Error(`${url} returned invalid JSON`); }
	};
	try {
		const phaseUrl = `https://bnxt.sportpress.info/api/v1/phase/season/${season}?lang=en`;
		const phases = await requestJson(phaseUrl, 'phase.json');
		const competitionId = phases.data?.[0]?.competition?.id;
		if (!competitionId) throw new Error(`No competition ID in official phase response for season ${season}`);
		const teamsUrl = `https://bnxt.sportpress.info/api/v1/competition-team/all?competition_id=${competitionId}&lang=en`;
		const competitionTeams = await requestJson(teamsUrl, 'competition-teams.json');
		const teams = competitionTeams.data || [];
		if (teams.length === 0) throw new Error(`No competition teams returned for ${competitionId}`);
		const recordsById = new Map();
		const conflictingDuplicates = [];
		for (const team of teams) {
			const url = `https://bnxt.sportpress.info/api/v1/competition-team/statistics-by-game/total/${team.id}?lang=en`;
			const payload = await requestJson(url, `team-${team.id}-games.json`);
			for (const game of payload.data || []) {
				const gameId = String(game?.id ?? '');
				if (!gameId) continue;
				const existing = recordsById.get(gameId);
				if (existing) {
					const signature = (record) => JSON.stringify({
						status: record.status,
						game_time: record.game_time,
						competitors: (record.competitors || []).map((competitor) => ({
							side: competitor.side,
							score: competitor.finalScore,
							teamId: competitor.competition_team?.id,
							team: competitor.competition_team?.name,
						})).sort((a, b) => Number(a.side) - Number(b.side)),
					});
					if (signature(existing) !== signature(game)) conflictingDuplicates.push(gameId);
				} else recordsById.set(gameId, game);
			}
		}

		const sourceDirectory = path.join(repositoryRoot, 'data', 'raw', 'europe', season);
		const rawFileNames = (await fs.readdir(sourceDirectory)).filter((name) => new RegExp(`^N${season}_\\d+\\.json$`).test(name));
		const rawIds = new Set(rawFileNames.map((name) => name.slice(0, -5)));
		const officialIds = new Set([...recordsById.keys()].map((id) => `N${season}_${id}`));
		const missingOfficialIds = [...rawIds].filter((id) => !officialIds.has(id)).sort();
		const officialOnlyIds = [...officialIds].filter((id) => !rawIds.has(id)).sort();
		let scoreMismatchCount = 0;
		const scoreMismatchSample = [];
		const statusCounts = {};
		for (const [providerId, game] of recordsById) {
			const status = String(game.status || '<missing>').toLowerCase();
			statusCounts[status] = (statusCounts[status] || 0) + 1;
			const home = (game.competitors || []).find((competitor) => Number(competitor.side) === 1);
			const away = (game.competitors || []).find((competitor) => Number(competitor.side) === 2);
			const rawId = `N${season}_${providerId}`;
			if (!rawIds.has(rawId)) continue;
			const raw = JSON.parse(await fs.readFile(path.join(sourceDirectory, `${rawId}.json`), 'utf8'));
			const mismatch = Number(home?.finalScore) !== Number(raw.homeTeam?.score) || Number(away?.finalScore) !== Number(raw.awayTeam?.score);
			if (mismatch) {
				scoreMismatchCount++;
				if (scoreMismatchSample.length < 20) scoreMismatchSample.push({ gameId: rawId, official: [home?.finalScore, away?.finalScore], box: [raw.homeTeam?.score, raw.awayTeam?.score] });
			}
		}

		const canonicalPath = path.join(repositoryRoot, 'data', 'SQL', 'BNXT.sqlite');
		const db = new DatabaseSync(canonicalPath, { readOnly: true });
		let canonicalGames;
		try { canonicalGames = db.prepare('SELECT id,game_state,home_score,away_score FROM games WHERE competition_id=? AND season_id=?').all('bnxt', season); }
		finally { db.close(); }
		const canonicalIds = new Set(canonicalGames.map((game) => String(game.id)));
		const canonicalStateCounts = {};
		for (const game of canonicalGames) canonicalStateCounts[game.game_state || '<missing>'] = (canonicalStateCounts[game.game_state || '<missing>'] || 0) + 1;
		const canonicalMissingOfficial = [...canonicalIds].filter((id) => !officialIds.has(id)).sort();
		const officialMissingCanonical = [...officialIds].filter((id) => !canonicalIds.has(id)).sort();
		const normalizedSchedule = {
			source: `https://bnxt.sportpress.info/api/v1/phase/season/${season}?lang=en`,
			competitionId: 'bnxt',
			season,
			seasonCode: `N${season}`,
			retrievedAt: manifest.capturedAt,
			providerCaptureId: captureId,
			complete: null,
			total: recordsById.size,
			games: [...recordsById.values()].map((game) => mapBnxtSportpressGame(game, season)),
		};
		const normalizedBytes = `${JSON.stringify(normalizedSchedule, null, 2)}\n`;
		const normalizedSchedulePath = path.join(repositoryRoot, 'data', 'raw', 'europe', `schedule_bnxt_${season}.json`);
		await fs.writeFile(normalizedSchedulePath, normalizedBytes);
		const report = {
			captureId,
			competitionId,
			providerTeamCount: teams.length,
			officialUniqueGameCount: recordsById.size,
			rawBoxFileCount: rawIds.size,
			canonicalCatalogGameCount: canonicalIds.size,
			statusCounts,
			conflictingDuplicateRecords: [...new Set(conflictingDuplicates)].sort(),
			rawGamesMissingOfficialLifecycle: missingOfficialIds,
			officialGamesMissingRawBox: officialOnlyIds,
			boxScoreComparisons: { compared: rawIds.size - missingOfficialIds.length, mismatches: scoreMismatchCount, sample: scoreMismatchSample },
			canonicalStateCounts,
			canonicalGamesMissingOfficialRecord: canonicalMissingOfficial,
			officialGamesMissingCanonicalRecord: officialMissingCanonical,
			normalizedSchedulePath,
			normalizedScheduleSha256: createHash('sha256').update(normalizedBytes).digest('hex'),
			captureDirectory: captureRoot,
		};
		const reportName = `bnxt-${season}-schedule-reconciliation.json`;
		await fs.writeFile(path.join(captureRoot, reportName), `${JSON.stringify(report, null, 2)}\n`);
		manifest.completedAt = new Date().toISOString();
		manifest.captureStatus = 'complete';
		manifest.reconciliationReport = reportName;
		await fs.writeFile(path.join(captureRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
		console.log(JSON.stringify(report, null, 2));
	} catch (error) {
		failures.push(error instanceof Error ? error.message : String(error));
		manifest.completedAt = new Date().toISOString();
		manifest.captureStatus = 'incomplete';
		manifest.failures = failures;
		await fs.mkdir(captureRoot, { recursive: true });
		await fs.writeFile(path.join(captureRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
		console.error(JSON.stringify({ captureDirectory: captureRoot, failures }, null, 2));
		process.exitCode = 1;
	}
}
