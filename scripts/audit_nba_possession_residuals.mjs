import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';

const databasePath = process.argv[2] || new URL('../data/SQL/NBA.sqlite', import.meta.url).pathname;
const databaseSha256 = await new Promise((resolve, reject) => {
	const hash = createHash('sha256');
	const stream = createReadStream(databasePath);
	stream.on('data', (chunk) => hash.update(chunk));
	stream.on('error', reject);
	stream.on('end', () => resolve(hash.digest('hex')));
});
const db = new DatabaseSync(databasePath, { readOnly: true });
const games = db.prepare(`
	SELECT g.id, g.home_team_id, g.away_team_id
	FROM games g
	WHERE EXISTS (SELECT 1 FROM game_play_by_play p WHERE p.game_id = g.id)
	AND (SELECT COUNT(*) FROM team_game_stats t WHERE t.game_id = g.id) = 2
	ORDER BY g.id
`).all();
const getEvents = db.prepare(`SELECT rowid AS event_row, period, clock, event_type, sub_type, team_id, player_id,
	description, home_score, away_score, shot_result
	FROM game_play_by_play WHERE game_id = ? ORDER BY rowid`);
const getTeams = db.prepare(`SELECT team_id, team_name, team_abbreviation FROM team_game_stats WHERE game_id = ?`);
const reasonGames = new Map();
const freeThrowShapes = new Map();
const reboundShapes = new Map();
const specialFreeThrowExamples = [];
const underspecifiedReboundExamples = [];
let unresolvedGames = 0;

function aliasesFor(name, abbreviation) {
	const words = String(name || '').trim().split(/\s+/).filter(Boolean);
	return [name, abbreviation, ...words.map((_, i) => words.slice(i).join(' '))];
}

function increment(map, key) {
	map.set(key, (map.get(key) || 0) + 1);
}

function addExample(target, gameId, event, limit = 30) {
	if (target.length < limit) target.push({
		gameId: String(gameId),
		row: Number(event.event_row),
		period: Number(event.period),
		eventType: Number(event.event_type),
		subType: event.sub_type == null ? null : Number(event.sub_type),
		teamId: event.team_id == null ? null : String(event.team_id),
		playerId: event.player_id == null ? null : String(event.player_id),
		description: String(event.description || ''),
		score: [Number(event.home_score) || 0, Number(event.away_score) || 0],
		shotResult: event.shot_result == null ? null : String(event.shot_result),
	});
}

for (const game of games) {
	const rows = getEvents.all(game.id);
	const teamRows = getTeams.all(game.id);
	const homeNames = teamRows.filter((row) => String(row.team_id) === String(game.home_team_id))
		.flatMap((row) => aliasesFor(row.team_name, row.team_abbreviation));
	const awayNames = teamRows.filter((row) => String(row.team_id) === String(game.away_team_id))
		.flatMap((row) => aliasesFor(row.team_name, row.team_abbreviation));
	const result = countNbaPossessions(rows, {
		homeTeamId: String(game.home_team_id),
		awayTeamId: String(game.away_team_id),
		homeTeamNames: homeNames,
		awayTeamNames: awayNames,
	});
	if (result.unresolved > 0) {
		unresolvedGames += 1;
		for (const reason of result.reasons) increment(reasonGames, reason);
	}

	let unresolvedMissedFtTeam = null;
	const playerReboundTotals = new Map();
	let knownOffense = null;
	for (const row of rows) {
		const type = Number(row.event_type);
		const desc = String(row.description || '');
		if (type === 3) {
			const attempt = desc.match(/(\d+)\s+of\s+(\d+)/i);
			const shape = /technical/i.test(desc) ? 'technical'
				: /flagrant/i.test(desc) ? 'flagrant'
				: /clear path/i.test(desc) ? 'clear-path'
				: /away from play/i.test(desc) ? 'away-from-play'
				: attempt ? `${attempt[1]}-of-${attempt[2]}` : 'attempt-index-absent';
			increment(freeThrowShapes, shape);
			if (/technical|flagrant|clear path|away from play/i.test(desc)) addExample(specialFreeThrowExamples, game.id, row);
			const teamId = row.team_id == null ? null : String(row.team_id);
			const made = String(row.shot_result || '').toLowerCase() === 'made';
			if (attempt && Number(attempt[1]) < Number(attempt[2])) unresolvedMissedFtTeam = teamId;
			else if (attempt) unresolvedMissedFtTeam = made ? null : teamId;
			continue;
		}
		if (type === 1 || type === 2) {
			const missed = type === 2 || /^\s*MISS\b/i.test(desc);
			if (row.team_id != null) {
				knownOffense = String(row.team_id);
				if (missed) unresolvedMissedFtTeam = knownOffense;
				else unresolvedMissedFtTeam = null;
			}
			continue;
		}
		if (type === 5 && row.team_id != null) {
			const teamId = String(row.team_id);
			knownOffense = teamId === String(game.home_team_id) ? String(game.away_team_id) : String(game.home_team_id);
			unresolvedMissedFtTeam = null;
			continue;
		}
		if (type !== 4) continue;
		const subtype = row.sub_type == null || row.sub_type === '' ? null : Number(row.sub_type);
		const totals = desc.match(/Off:(\d+)\s+Def:(\d+)/i);
		let shape;
		if (unresolvedMissedFtTeam && row.team_id != null && String(row.team_id) === unresolvedMissedFtTeam) {
			shape = 'rebound-row-after-free-throw';
			unresolvedMissedFtTeam = null;
		} else if (subtype === 0) shape = 'explicit-defensive-subtype';
		else if (subtype === 1) shape = 'explicit-offensive-subtype';
		else if (/defensive rebound/i.test(desc)) shape = 'defensive-description';
		else if (/offensive rebound/i.test(desc)) shape = 'offensive-description';
		else if (totals && row.player_id == null) shape = 'cumulative-counters-no-player-id';
		else if (totals && row.player_id != null) {
			const playerId = String(row.player_id);
			const current = [Number(totals[1]), Number(totals[2])];
			const previous = playerReboundTotals.get(playerId);
			if (!previous) shape = current[0] === 1 && current[1] === 0 ? 'counter-first-offensive'
				: current[0] === 0 && current[1] === 1 ? 'counter-first-defensive' : 'counter-first-ambiguous';
			else if (current[0] - previous[0] === 1 && current[1] - previous[1] === 0) shape = 'counter-plus-one-offensive';
			else if (current[1] - previous[1] === 1 && current[0] - previous[0] === 0) shape = 'counter-plus-one-defensive';
			else if (current[0] === previous[0] && current[1] === previous[1]) shape = 'counter-unchanged';
			else if (current[0] < previous[0] || current[1] < previous[1]) shape = 'counter-decreased';
			else shape = 'counter-jump-or-both-changed';
			playerReboundTotals.set(playerId, current);
		} else if (/team rebound/i.test(desc)) shape = 'team-rebound-no-subtype-or-counter';
		else shape = 'no-subtype-or-counter';
		increment(reboundShapes, shape);
		if (shape === 'cumulative-counters-no-player-id' || shape.startsWith('counter-') && !shape.includes('plus-one')
			|| shape === 'team-rebound-no-subtype-or-counter' || shape === 'no-subtype-or-counter') {
			addExample(underspecifiedReboundExamples, game.id, row);
		}
		if (row.team_id != null) {
			const teamId = String(row.team_id);
			if (knownOffense !== teamId) knownOffense = teamId;
		}
	}
}

function sortedCounts(map) {
	return Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

console.log(JSON.stringify({
	formatVersion: 'nba-possession-residuals-v1',
	databasePath,
	databaseSha256,
	gamesAnalyzed: games.length,
	unresolvedGames,
	unresolvedReasonGameCounts: sortedCounts(reasonGames),
	freeThrowEventShapes: sortedCounts(freeThrowShapes),
	reboundEventShapes: sortedCounts(reboundShapes),
	specialFreeThrowExamples,
	underspecifiedReboundExamples,
	interpretation: 'Read-only morphology report. Event-shape classification is not event adjudication; representative rebound examples are drawn from underspecified row shapes and are not guaranteed to be unresolved by the full possession state machine. No output from this report is an accepted possession label.',
}, null, 2));
db.close();
