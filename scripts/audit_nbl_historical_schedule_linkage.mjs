#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function nameKey(value) {
	const key = String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
	return key === 'nzbreakers' ? 'newzealandbreakers' : key;
}

function numeric(value) {
	if (value === null || value === undefined || value === '') return null;
	const result = Number(value);
	return Number.isFinite(result) ? result : null;
}

/** Match only an exact two-team identity and both final scores. */
export function matchLegacyNblGame(boxRows, providerGames) {
	if (boxRows.length !== 2 || !boxRows[0].team_name || !boxRows[1].team_name
		|| nameKey(boxRows[0].team_name) === nameKey(boxRows[1].team_name)) {
		return { status: 'invalid_box_game_pair', matches: [] };
	}
	const expected = new Map(boxRows.map((row) => [nameKey(row.team_name), numeric(row.pts)]));
	const pairMatches = providerGames.filter((game) => {
		const homeKey = nameKey(game.homeTeamName), awayKey = nameKey(game.awayTeamName);
		return homeKey && awayKey && expected.has(homeKey) && expected.has(awayKey) && homeKey !== awayKey;
	});
	const scoreMatches = pairMatches.filter((game) =>
		expected.get(nameKey(game.homeTeamName)) === numeric(game.homeScore)
		&& expected.get(nameKey(game.awayTeamName)) === numeric(game.awayScore));
	if (scoreMatches.length === 1) return { status: 'unique_exact_team_pair_and_score', matches: scoreMatches };
	if (scoreMatches.length > 1) return { status: 'ambiguous_exact_team_pair_and_score', matches: scoreMatches };
	return { status: pairMatches.length ? 'team_pair_score_mismatch' : 'no_exact_team_pair', matches: pairMatches };
}

/** Prefer a shared provider identity over an ambiguous team/score signature. */
export function matchLegacyNblGameByProviderId(legacyGameId, season, boxRows, providerGames) {
	const prefix = `O${season}_`;
	if (!String(legacyGameId).startsWith(prefix)) return { status: 'no_provider_id_key', matches: [] };
	const providerId = String(legacyGameId).slice(prefix.length);
	const idMatches = providerGames.filter((game) => game.providerGameId === providerId);
	if (idMatches.length !== 1) return { status: idMatches.length ? 'ambiguous_provider_id' : 'no_provider_id_match', matches: idMatches };
	const providerGame = idMatches[0];
	const expected = new Map(boxRows.map((row) => [nameKey(row.team_name), numeric(row.pts)]));
	const teamsMatch = boxRows.length === 2
		&& expected.has(nameKey(providerGame.homeTeamName))
		&& expected.has(nameKey(providerGame.awayTeamName))
		&& nameKey(providerGame.homeTeamName) !== nameKey(providerGame.awayTeamName);
	if (!teamsMatch) return { status: 'provider_id_team_mismatch', matches: idMatches };
	const scoreMatches = expected.get(nameKey(providerGame.homeTeamName)) === numeric(providerGame.homeScore)
		&& expected.get(nameKey(providerGame.awayTeamName)) === numeric(providerGame.awayScore);
	return { status: scoreMatches ? 'exact_provider_id_team_and_score' : 'provider_id_score_mismatch', matches: idMatches };
}

/** Do not label every catalog team missing when a season has no provider captures. */
export function boxTeamsMissingFromProviderCaptures(boxTeamNames, providerGames) {
	if (providerGames.length === 0) return [];
	const providerTeamNames = new Set(providerGames.flatMap((game) => [nameKey(game.homeTeamName), nameKey(game.awayTeamName)]));
	return boxTeamNames.filter((name) => !providerTeamNames.has(nameKey(name)));
}

/** Report catalog games containing teams absent from the season's provider captures. */
export function boxPairsMissingProviderTeams(rowsByGame, providerGames) {
	if (providerGames.length === 0) return [];
	const providerTeamNames = new Set(providerGames.flatMap((game) => [nameKey(game.homeTeamName), nameKey(game.awayTeamName)]));
	return [...rowsByGame.entries()]
		.filter(([, rows]) => rows.some((row) => !providerTeamNames.has(nameKey(row.team_name))))
		.map(([gameId, rows]) => ({ gameId, teams: rows.map((row) => row.team_name), scores: rows.map((row) => numeric(row.pts)) }));
}

async function loadProviderGames(rawRoot, season) {
	const directory = path.join(rawRoot, 'pbp', String(season));
	const files = await fs.readdir(directory).catch(() => []);
	const games = [];
	for (const file of files.filter((name) => name.endsWith('.json'))) {
		try {
			const capture = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
			const data = capture.data;
			if (!data?.home_team?.name || !data?.away_team?.name) continue;
			games.push({
				captureFile: file,
				providerGameId: String(data.id || file.replace(/\.json$/, '')),
				season: String(data.season?.year || season),
				startTime: String(data.start_time_datetime || data.start_time || ''),
				homeTeamName: String(data.home_team.name), awayTeamName: String(data.away_team.name),
				homeTeamProviderId: String(data.home_team.id || ''), awayTeamProviderId: String(data.away_team.id || ''),
				homeScore: numeric(data.home_score), awayScore: numeric(data.away_score),
				teamStatistics: Array.isArray(data.calculated_team_statistics) ? data.calculated_team_statistics : [],
			});
		} catch { /* Invalid captures are excluded and counted by raw file totals. */ }
	}
	return { directory, files: files.filter((name) => name.endsWith('.json')).length, games };
}

export async function auditNblHistoricalScheduleLinkage(databasePath, rawRoot, seasons = null) {
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const allBoxRows = db.prepare('SELECT game_id,team_id,team_name,pts,season FROM team_game_stats ORDER BY season,game_id,team_id').all();
		const seasonValues = seasons || [...new Set(allBoxRows.map((row) => String(row.season)))].sort();
		const seasonReports = [];
		for (const season of seasonValues) {
			const providerCapture = await loadProviderGames(rawRoot, season);
			const providerGames = providerCapture.games;
			const rowsByGame = new Map();
			for (const row of allBoxRows.filter((entry) => String(entry.season) === String(season))) {
				rowsByGame.set(String(row.game_id), [...(rowsByGame.get(String(row.game_id)) || []), row]);
			}
			const boxTeamNames = [...new Set(allBoxRows.filter((row) => String(row.season) === String(season)).map((row) => String(row.team_name)))].sort();
			const boxPairsWithoutProviderTeams = boxPairsMissingProviderTeams(rowsByGame, providerGames);
			const summary = { season: String(season), canonicalGames: rowsByGame.size, providerCaptureFiles: providerCapture.files,
				providerGames: providerGames.length, exactProviderIdMatches: 0, providerIdConflicts: 0,
				uniquePairScoreCandidates: 0, ambiguousPairScoreCandidates: 0, pairScoreMismatchCandidates: 0, noExactTeamPair: 0,
				invalidBoxPair: 0, boxTeamsMissingFromProviderCaptures: boxTeamsMissingFromProviderCaptures(boxTeamNames, providerGames),
				boxPairsMissingProviderTeams: boxPairsWithoutProviderTeams, matches: [], unresolvedGames: [] };
			for (const [legacyGameId, boxRows] of rowsByGame) {
				const idResult = matchLegacyNblGameByProviderId(legacyGameId, season, boxRows, providerGames);
				const result = idResult.status === 'exact_provider_id_team_and_score'
					? idResult : idResult.status === 'no_provider_id_match' || idResult.status === 'no_provider_id_key'
						? matchLegacyNblGame(boxRows, providerGames) : idResult;
				if (result.status === 'exact_provider_id_team_and_score') {
					summary.exactProviderIdMatches++;
					const providerGame = result.matches[0];
					summary.matches.push({ legacyGameId, providerGameId: providerGame.providerGameId, captureFile: providerGame.captureFile, startTime: providerGame.startTime,
						teams: boxRows.map((row) => row.team_name), score: boxRows.map((row) => ({ team: row.team_name, points: Number(row.pts) })),
						matchBasis: 'shared provider game ID, team identity, and both final scores' });
				} else if (result.status === 'unique_exact_team_pair_and_score') {
					summary.uniquePairScoreCandidates++;
					const providerGame = result.matches[0];
					summary.matches.push({ legacyGameId, providerGameId: providerGame.providerGameId, captureFile: providerGame.captureFile, startTime: providerGame.startTime,
						teams: boxRows.map((row) => row.team_name), score: boxRows.map((row) => ({ team: row.team_name, points: Number(row.pts) })),
						matchBasis: 'candidate only: normalized team-name pair plus both final scores; no shared game ID/date evidence' });
				} else {
					if (result.status === 'ambiguous_exact_team_pair_and_score') summary.ambiguousPairScoreCandidates++;
					else if (result.status === 'team_pair_score_mismatch') summary.pairScoreMismatchCandidates++;
					else if (result.status === 'no_exact_team_pair') summary.noExactTeamPair++;
					else if (result.status === 'provider_id_score_mismatch' || result.status === 'provider_id_team_mismatch' || result.status === 'ambiguous_provider_id') summary.providerIdConflicts++;
					else summary.invalidBoxPair++;
					summary.unresolvedGames.push({
						legacyGameId,
						status: result.status,
						teams: boxRows.map((row) => row.team_name),
						scores: boxRows.map((row) => numeric(row.pts)),
						providerCandidates: result.matches.map((game) => ({
							providerGameId: game.providerGameId, captureFile: game.captureFile,
							startTime: game.startTime, homeTeamName: game.homeTeamName,
							awayTeamName: game.awayTeamName, homeScore: game.homeScore, awayScore: game.awayScore,
						})),
					});
				}
			}
			seasonReports.push(summary);
		}
		return { auditVersion: 'nbl-historical-schedule-linkage-v1', generatedAt: new Date().toISOString(),
			database: path.resolve(databasePath), rawRoot: path.resolve(rawRoot), seasons: seasonReports };
	} finally { db.close(); }
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const root = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(root, 'data/SQL/NBL.sqlite'));
	const rawRoot = path.resolve(process.argv[3] || path.join(root, 'data/raw/nbl'));
	const report = await auditNblHistoricalScheduleLinkage(databasePath, rawRoot);
	console.log(JSON.stringify(report, null, 2));
}
