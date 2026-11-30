#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function normalize(value) {
	return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Read-only diagnostic for BNXT normalized PBP event actors against same-game, same-team box rosters. */
export function auditBnxtPbpIdentity(databasePath, seasons = ['2026', '2027']) {
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const placeholders = seasons.map(() => '?').join(',');
		const players = db.prepare(`SELECT game_id,team_id,player_id,player_name FROM player_game_stats
			WHERE lower(league)='bnxt' AND season IN (${placeholders})`).all(...seasons);
		const rosters = new Map();
		for (const player of players) {
			const key = `${player.game_id}:${player.team_id}`;
			rosters.set(key, [...(rosters.get(key) || []), player]);
		}
		const events = db.prepare(`SELECT e.game_id,e.team_id,e.player_id,e.event_type,e.description,g.season_id
			FROM game_play_by_play e JOIN games g ON g.id=e.game_id
			WHERE lower(g.competition_id)='bnxt' AND g.season_id IN (${placeholders})
			AND e.player_id IS NOT NULL AND trim(e.player_id)<>''`).all(...seasons);
		const counts = { total: events.length, exactIdOrName: 0, uniqueInitialSurname: 0, ambiguousInitialSurname: 0, unmatched: 0, missingSameTeamRoster: 0 };
		const examples = { ambiguous: [], unmatched: [] };
		for (const event of events) {
			const roster = rosters.get(`${event.game_id}:${event.team_id}`);
			if (!roster) { counts.missingSameTeamRoster++; continue; }
			const actor = normalize(event.player_id);
			const exact = roster.filter((player) => normalize(player.player_id) === actor || normalize(player.player_name) === actor);
			if (exact.length === 1) { counts.exactIdOrName++; continue; }
			const actorParts = String(event.player_id).trim().split(/\s+/);
			const actorInitial = normalize(actorParts[0]?.replace('.', ''))[0] || '';
			const actorSurname = normalize(actorParts.at(-1));
			const candidates = roster.filter((player) => {
				const names = String(player.player_name ?? '').trim().split(/\s+/);
				const firstInitial = normalize(names[0] || '')[0] || '';
				return normalize(names.at(-1)) === actorSurname && firstInitial === actorInitial;
			});
			if (candidates.length === 1) counts.uniqueInitialSurname++;
			else if (candidates.length > 1) {
				counts.ambiguousInitialSurname++;
				if (examples.ambiguous.length < 20) examples.ambiguous.push({ gameId: event.game_id, teamId: event.team_id, actor: event.player_id, candidates: candidates.map((player) => player.player_name) });
			} else {
				counts.unmatched++;
				if (examples.unmatched.length < 20) examples.unmatched.push({ gameId: event.game_id, teamId: event.team_id, actor: event.player_id, type: event.event_type, description: event.description });
			}
		}
		const gameCounts = db.prepare(`SELECT g.season_id,count(DISTINCT e.game_id) games,count(e.event_id) events
			FROM game_play_by_play e JOIN games g ON g.id=e.game_id
			WHERE lower(g.competition_id)='bnxt' AND g.season_id IN (${placeholders})
			GROUP BY g.season_id ORDER BY g.season_id`).all(...seasons);
		return { auditVersion: 'bnxt-pbp-identity-v1', database: path.resolve(databasePath), seasons, gameCounts, counts, examples };
	} finally { db.close(); }
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const root = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(root, 'data/SQL/BNXT.sqlite'));
	const seasons = process.argv.slice(3).length ? process.argv.slice(3) : ['2026', '2027'];
	console.log(JSON.stringify(auditBnxtPbpIdentity(databasePath, seasons), null, 2));
}
