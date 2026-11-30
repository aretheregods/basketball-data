#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { BnxtScraper } from '../src/scrapers/europe/BnxtScraper.mjs';
import { transformBnxtPbp } from '../src/scrapers/europe/pbp/BnxtPbpTransformer.mjs';
import { resolveBnxtPbpIdentities } from '../src/scrapers/europe/pbp/BnxtPbpIdentityResolver.mjs';

const CORE_STATS = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'plus_minus'];

/** Verify official BNXT box captures as a scratch roster/PBP candidate. Does not write canonical data. */
export async function verifyBnxtOfficialCandidate({ captureDirectory, boxDirectory, pbpDirectory, catalogPath }) {
	const manifest = JSON.parse(await fs.readFile(path.join(captureDirectory, 'manifest.json'), 'utf8'));
	const catalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
	const games = new Map((catalog.europe_games || catalog.games || []).map((game) => [String(game.id), game]));
	const scraper = new BnxtScraper();
	const reports = [];
	for (const record of manifest.records) {
		if (record.status !== 200 || !record.file) throw new Error(`Official source capture unavailable for ${record.gameId}`);
		const text = await fs.readFile(record.file, 'utf8');
		const digest = createHash('sha256').update(text).digest('hex');
		if (digest !== record.sha256) throw new Error(`Official source hash mismatch for ${record.gameId}`);
		const game = games.get(String(record.gameId));
		if (!game) throw new Error(`Canonical game metadata missing: ${record.gameId}`);
		const official = JSON.parse(text);
		const candidate = await scraper.parseBnxtPayload(official.data, {
			game_time: `${game.game_date} 00:00:00`,
			competitors: [
				{ side: 1, finalScore: game.home_score },
				{ side: 2, finalScore: game.away_score },
			],
		}, String(game.id), 'bnxt', String(game.season_id), '');
		const canonicalBox = JSON.parse(await fs.readFile(path.join(boxDirectory, `${record.gameId.split('_').at(-1)}.json`), 'utf8'));
		const canonicalPlayers = [...(canonicalBox.homeTeam?.players || []), ...(canonicalBox.awayTeam?.players || [])];
		const candidatePlayers = [
			...candidate.homeTeam.players.map((player) => ({ ...player, player_id: player.playerId, player_name: player.playerName, team_id: String(game.home_team_id) })),
			...candidate.awayTeam.players.map((player) => ({ ...player, player_id: player.playerId, player_name: player.playerName, team_id: String(game.away_team_id) })),
		];
		const canonicalByName = new Map(canonicalPlayers.map((player) => [String(player.playerName).normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, ''), player]));
		const playerStatMismatches = [];
		let canonicalMissingPlayers = 0;
		for (const player of candidatePlayers) {
			const key = String(player.playerName).normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');
			const local = canonicalByName.get(key);
			if (!local) { canonicalMissingPlayers++; continue; }
			for (const field of CORE_STATS) {
				if (Number(player.statistics[field] ?? 0) !== Number(local.statistics[field] ?? 0)) {
					playerStatMismatches.push({ playerName: player.playerName, field, official: player.statistics[field], local: local.statistics[field] });
				}
			}
		}
		const canonicalTeams = {
			homeTeamId: String(game.home_team_id), awayTeamId: String(game.away_team_id),
			homeTeamName: String(game.home_team_name || candidate.homeTeam.teamName),
			awayTeamName: String(game.away_team_name || candidate.awayTeam.teamName),
		};
		const rawPbp = JSON.parse(await fs.readFile(path.join(pbpDirectory, `${game.id}.json`), 'utf8'));
		const transformed = transformBnxtPbp(String(game.id), rawPbp, canonicalTeams);
		const resolved = resolveBnxtPbpIdentities(String(game.id), transformed.events, transformed.stints, candidatePlayers, canonicalTeams);
		const validStints = resolved.stints.filter((stint) => {
			const home = JSON.parse(stint.home_lineup_hash || '[]');
			const away = JSON.parse(stint.away_lineup_hash || '[]');
			return home.length === 5 && away.length === 5 && new Set(home).size === 5 && new Set(away).size === 5;
		});
		const exactFiveSeconds = validStints.reduce((sum, stint) => sum + Math.max(0, Number(stint.duration_seconds) || 0), 0);
		const totalStintSeconds = resolved.stints.reduce((sum, stint) => sum + Math.max(0, Number(stint.duration_seconds) || 0), 0);
		reports.push({
			gameId: String(game.id), officialCaptureSha256: digest,
			officialPlayerRows: candidatePlayers.length, canonicalPlayerRows: canonicalPlayers.length,
			canonicalMissingPlayers, playerStatFieldsCompared: (candidatePlayers.length - canonicalMissingPlayers) * CORE_STATS.length,
			playerStatMismatches, homeScoreMatches: candidate.homeTeam.score === Number(game.home_score),
			awayScoreMatches: candidate.awayTeam.score === Number(game.away_score),
			homeTeamTotalMatchesCatalog: candidate.homeTeam.statistics.pts === Number(game.home_score),
			awayTeamTotalMatchesCatalog: candidate.awayTeam.statistics.pts === Number(game.away_score),
			eventRows: resolved.events.length, stintRows: resolved.stints.length,
			identitySummary: resolved.summary, exactFiveStints: validStints.length,
			exactFiveSeconds, totalStintSeconds,
		});
	}
	const result = { auditVersion: 'bnxt-official-candidate-v1', capturedAt: manifest.capturedAt, games: reports };
	assertBnxtCandidateAccepted(result);
	return result;
}

/** Fail closed when a candidate has any source, score, stat, actor, or lineup integrity failure. */
export function assertBnxtCandidateAccepted(result) {
	const failures = result.games.flatMap((game) => {
		const reasons = [];
		if (!game.homeScoreMatches || !game.awayScoreMatches) reasons.push('catalog score mismatch');
		if (!game.homeTeamTotalMatchesCatalog || !game.awayTeamTotalMatchesCatalog) reasons.push('team total mismatch');
		if (game.playerStatMismatches.length) reasons.push(`${game.playerStatMismatches.length} player stat mismatch(es)`);
		if (game.identitySummary.ambiguous || game.identitySummary.unmatched || game.identitySummary.quarantinedLineupSides) reasons.push('unresolved player/lineup identity');
		if (game.exactFiveSeconds !== game.totalStintSeconds || game.totalStintSeconds !== 2400) reasons.push('incomplete exact-five game duration');
		return reasons.map((reason) => `${game.gameId}: ${reason}`);
	});
	if (failures.length) throw new Error(`BNXT official candidate acceptance failed: ${failures.join('; ')}`);
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const root = path.resolve(import.meta.dirname, '..');
	const result = await verifyBnxtOfficialCandidate({
		captureDirectory: path.resolve(process.argv[2] || path.join(root, 'data/raw/europe/pbp-source-audit/bnxt/2026-11-29')),
		boxDirectory: path.resolve(process.argv[3] || path.join(root, 'data/raw/europe/bnxt/2027')),
		pbpDirectory: path.resolve(process.argv[4] || path.join(root, 'data/raw/europe/pbp/bnxt/2027')),
		catalogPath: path.resolve(process.argv[5] || path.join(root, 'data/transformed/europe/2027/transformed.json')),
	});
	const output = '/tmp/bnxt-official-candidate-verification.json';
	await fs.writeFile(output, JSON.stringify(result, null, 2));
	console.log(JSON.stringify({ ...result, report: output }, null, 2));
}
