#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { transformNbaPbp } from '../src/scrapers/nba/pbp/NbaPbpTransformer.mjs';

function countPbpActions(payload) {
	return payload?.game?.actions || payload?.game?.plays || payload?.actions || payload?.plays ||
		payload?.resultSets?.find((set) => set?.name === 'PlayByPlay')?.rowSet || [];
}

function isRosterFive(lineup, roster, teamId) {
	return lineup.length === 5 && new Set(lineup).size === 5 &&
		lineup.every((playerId) => roster.some((player) => player.id === playerId && player.teamId === teamId));
}

function rotationRows(payload) {
	const rows = [];
	for (const set of payload?.resultSets || []) {
		if (!Array.isArray(set?.headers) || !Array.isArray(set?.rowSet)) continue;
		const index = Object.fromEntries(set.headers.map((header, i) => [header, i]));
		for (const row of set.rowSet) rows.push({
			id: String(row[index.PERSON_ID]), teamId: String(row[index.TEAM_ID]),
			in: Number(row[index.IN_TIME_REAL]), out: Number(row[index.OUT_TIME_REAL]),
		});
	}
	return rows;
}

/** Read-only audit of timestamped source-refresh captures against the local NBA box and GameRotation data. */
export async function auditNbaPbpSourceRefresh(manifestPath, databasePath) {
	const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const reports = [];
		for (const record of manifest.records || []) {
			const capturePath = path.resolve(path.dirname(manifestPath), record.file.split('/').at(-1));
			const rawText = await fs.readFile(capturePath, 'utf8');
			const captureHash = createHash('sha256').update(rawText).digest('hex');
			const raw = JSON.parse(rawText);
			const gameId = String(record.gameId);
			const game = db.prepare('SELECT id,home_team_id,away_team_id,home_score,away_score FROM games WHERE id=?').get(gameId);
			if (!game) throw new Error(`No canonical NBA game row for ${gameId}`);
			const rosterRows = db.prepare('SELECT player_id,player_name,team_id,start_position FROM player_game_stats WHERE game_id=?').all(gameId);
			const roster = rosterRows.map((player) => ({ id: String(player.player_id), name: String(player.player_name || ''), teamId: String(player.team_id) }));
			const homeTeamId = String(game.home_team_id), awayTeamId = String(game.away_team_id);
			const home = roster.filter((player) => player.teamId === homeTeamId);
			const away = roster.filter((player) => player.teamId === awayTeamId);
			const starters = { home: [], away: [] };
			for (const player of rosterRows) {
				if (!String(player.start_position || '').trim()) continue;
				if (String(player.team_id) === homeTeamId) starters.home.push(String(player.player_id));
				if (String(player.team_id) === awayTeamId) starters.away.push(String(player.player_id));
			}
			const context = { ...starters, homeTeamId, awayTeamId,
				rosterByTeam: { [homeTeamId]: home, [awayTeamId]: away } };
			const transformed = transformNbaPbp(gameId, raw, 'NBA2026', context);
			const events = transformed.events || [];
			const stints = transformed.stints || [];
			const terminal = events.at(-1);
			const rotationsDir = path.resolve('data/raw/nba/gamerotation/2026-27', gameId);
			const rotationFile = (await fs.readdir(rotationsDir)).filter((file) => file.endsWith('.json')).sort().at(-1);
			if (!rotationFile) throw new Error(`No GameRotation capture for ${gameId}`);
			const rotations = rotationRows(JSON.parse(await fs.readFile(path.join(rotationsDir, rotationFile), 'utf8')));
			let actorEventsChecked = 0, actorsOutsideRotation = 0;
			for (const event of events) {
				if (![1, 2, 3, 4, 5, 10].includes(Number(event.event_type))) continue;
				const playerId = String(event.player_id ?? '');
				if (!playerId || playerId === '0' || !roster.some((player) => player.id === playerId)) continue;
				const period = Number(event.period);
				const remaining = Number(event.seconds_remaining);
				const periodLength = period <= 4 ? 720 : 300;
				const elapsed = (period <= 4 ? (period - 1) * 720 : 4 * 720 + (period - 5) * 300) + periodLength - remaining;
				const matching = rotations.filter((rotation) => rotation.id === playerId && rotation.teamId === String(event.team_id));
				if (!matching.length) continue;
				actorEventsChecked++;
				if (!matching.some((rotation) => rotation.in / 10 <= elapsed + 1 && rotation.out / 10 >= elapsed - 1)) actorsOutsideRotation++;
			}
			let stintHomePoints = 0, stintAwayPoints = 0, durationSeconds = 0, exactRosterFiveStints = 0;
			for (const stint of stints) {
				stintHomePoints += Number(stint.home_pts) || 0;
				stintAwayPoints += Number(stint.away_pts) || 0;
				durationSeconds += Number(stint.duration_seconds) || 0;
				let homeLineup = [], awayLineup = [];
				try { homeLineup = JSON.parse(stint.home_lineup_hash || '[]'); awayLineup = JSON.parse(stint.away_lineup_hash || '[]'); } catch { /* invalid lineup remains ineligible */ }
				if (isRosterFive(homeLineup, roster, homeTeamId) && isRosterFive(awayLineup, roster, awayTeamId)) exactRosterFiveStints++;
			}
			reports.push({ gameId, source: record.source, sourceUrl: record.url, captureHashMatchesManifest: captureHash === record.sha256,
				captureSha256: captureHash, sourceActionCount: countPbpActions(raw).length, transformedEvents: events.length,
				transformedStints: stints.length, terminalScore: terminal ? [terminal.home_score, terminal.away_score] : null,
				boxScore: [game.home_score, game.away_score], stintScore: [stintHomePoints, stintAwayPoints], durationSeconds,
				exactRosterFiveStints, rosteredActorEventsChecked: actorEventsChecked, actorsOutsideRotationIntervals: actorsOutsideRotation,
				starterCounts: [starters.home.length, starters.away.length] });
		}
		return { auditVersion: 'nba-pbp-source-refresh-v1', manifestPath: path.resolve(manifestPath), reports };
	} finally { db.close(); }
}

const args = process.argv.slice(2);
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
	const manifestPath = path.resolve(args[0] || 'data/raw/nba/pbp-source-audit/2026-11-29/manifest.json');
	const databasePath = path.resolve(args[1] || 'data/SQL/NBA.sqlite');
	console.log(JSON.stringify(await auditNbaPbpSourceRefresh(manifestPath, databasePath), null, 2));
}
