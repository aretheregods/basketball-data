import { DatabaseSync } from 'node:sqlite';
import { countNbaPossessions } from '../src/utils/possession_reconciliation.mjs';

const databasePath = process.argv[2] || new URL('../data/SQL/NBA.sqlite', import.meta.url).pathname;
const db = new DatabaseSync(databasePath, { readOnly: true });
const games = db.prepare(`
	SELECT g.id, g.home_team_id, g.away_team_id
	FROM games g
	WHERE EXISTS (SELECT 1 FROM game_play_by_play p WHERE p.game_id = g.id)
	AND (SELECT COUNT(*) FROM team_game_stats t WHERE t.game_id = g.id) = 2
	ORDER BY g.id
`).all();
const getEvents = db.prepare(`SELECT rowid AS event_row, period, clock, event_type, sub_type, team_id, player_id, description,
	home_score, away_score, is_scoring_play, shot_result
	FROM game_play_by_play WHERE game_id = ? ORDER BY rowid`);
const getTeams = db.prepare(`SELECT team_id, team_name, team_abbreviation, fga, fta, oreb, tov FROM team_game_stats WHERE game_id = ?`);
const getStints = db.prepare(`SELECT home_lineup_hash, away_lineup_hash, possessions FROM game_stints WHERE game_id = ?`);
const absoluteErrors = [];
const signedErrors = [];
const boxGameAbsoluteErrors = [];
const stintGameAbsoluteErrors = [];
let eligible = 0;
let unresolvedGames = 0;
let boxEstimatorComparable = 0;
let stintComparable = 0;
let eventCount = 0;
const reasonCounts = new Map();
const eventReasonCounts = new Map();
const unresolvedEventSamples = [];

function teamNameAliases(name, abbreviation) {
	const words = String(name || '').trim().split(/\s+/).filter(Boolean);
	const suffixes = words.map((_, index) => words.slice(index).join(' '));
	return [name, abbreviation, ...suffixes];
}

for (const game of games) {
	const events = getEvents.all(game.id);
	eventCount += events.length;
	const teamRows = getTeams.all(game.id);
	const result = countNbaPossessions(events, {
		homeTeamId: game.home_team_id,
		awayTeamId: game.away_team_id,
		homeTeamNames: teamRows.filter((row) => String(row.team_id) === String(game.home_team_id)).flatMap((row) => teamNameAliases(row.team_name, row.team_abbreviation)),
		awayTeamNames: teamRows.filter((row) => String(row.team_id) === String(game.away_team_id)).flatMap((row) => teamNameAliases(row.team_name, row.team_abbreviation)),
	});
	if (result.unresolved > 0) {
		unresolvedGames += 1;
		for (const reason of result.reasons) reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
		for (const row of result.unresolvedEvents) {
			eventReasonCounts.set(row.reason, (eventReasonCounts.get(row.reason) || 0) + 1);
			if (unresolvedEventSamples.length < 60) {
				const contextEvent = (index) => {
					const context = events[index];
					return context ? {
						row: Number(context.event_row),
						type: Number(context.event_type),
						teamId: context.team_id == null ? null : String(context.team_id),
						description: String(context.description || ''),
						score: [Number(context.home_score) || 0, Number(context.away_score) || 0],
					} : null;
				};
				unresolvedEventSamples.push({
					gameId: String(game.id),
					...row,
					previous: [contextEvent(row.sourceIndex - 2), contextEvent(row.sourceIndex - 1)],
					next: [contextEvent(row.sourceIndex + 1), contextEvent(row.sourceIndex + 2)],
				});
			}
		}
	} else {
		eligible += 1;
	}
	if (teamRows.length === 2 && teamRows.every((row) => [row.fga, row.fta, row.oreb, row.tov].every(Number.isFinite))) {
		boxEstimatorComparable += 1;
		let boxGameTotal = 0;
		for (const row of teamRows) {
			const observed = String(row.team_id) === String(game.home_team_id) ? result.home : result.away;
			const estimate = Number(row.fga) + 0.44 * Number(row.fta) - Number(row.oreb) + Number(row.tov);
			boxGameTotal += estimate;
			const delta = observed - estimate;
			absoluteErrors.push(Math.abs(delta));
			signedErrors.push(delta);
		}
		boxGameAbsoluteErrors.push(Math.abs(result.home + result.away - boxGameTotal));
		const stints = getStints.all(game.id);
		if (stints.length && stints.every((row) => Number.isFinite(Number(row.possessions)))) {
			const stintTotal = stints.reduce((sum, row) => sum + Number(row.possessions), 0);
			stintGameAbsoluteErrors.push(Math.abs(result.home + result.away - stintTotal));
		}
	}
	const stints = getStints.all(game.id);
	if (stints.length && stints.every((row) => row.home_lineup_hash !== '["0"]' && row.away_lineup_hash !== '["0"]')) {
		stintComparable += 1;
	}
}

function quantile(values, q) {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return Number(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))].toFixed(3));
}

console.log(JSON.stringify({
	formulaVersion: 'nba-pbp-possession-count-v1',
	databasePath,
	gamesWithPbpAndTwoTeamRows: games.length,
	eventsRead: eventCount,
	fullyResolvedGames: eligible,
	unresolvedGames,
	boxEstimatorComparableGames: boxEstimatorComparable,
	teamGameAbsoluteError: {
		count: absoluteErrors.length,
		mae: Number((absoluteErrors.reduce((sum, value) => sum + value, 0) / Math.max(1, absoluteErrors.length)).toFixed(3)),
		median: quantile(absoluteErrors, 0.5),
	p95: quantile(absoluteErrors, 0.95),
	},
	teamGameSignedError: {
		mean: Number((signedErrors.reduce((sum, value) => sum + value, 0) / Math.max(1, signedErrors.length)).toFixed(3)),
	},
	gameTotalAbsoluteErrorVsBoxEstimate: {
		count: boxGameAbsoluteErrors.length,
		mae: Number((boxGameAbsoluteErrors.reduce((sum, value) => sum + value, 0) / Math.max(1, boxGameAbsoluteErrors.length)).toFixed(3)),
		median: quantile(boxGameAbsoluteErrors, 0.5),
		p95: quantile(boxGameAbsoluteErrors, 0.95),
	},
	gameTotalAbsoluteErrorVsStints: {
		count: stintGameAbsoluteErrors.length,
		mae: Number((stintGameAbsoluteErrors.reduce((sum, value) => sum + value, 0) / Math.max(1, stintGameAbsoluteErrors.length)).toFixed(3)),
		median: quantile(stintGameAbsoluteErrors, 0.5),
		p95: quantile(stintGameAbsoluteErrors, 0.95),
	},
	stintGameCountWithNonplaceholderLineups: stintComparable,
	unresolvedReasonGameCounts: Object.fromEntries([...reasonCounts.entries()].sort()),
	unresolvedReasonEventCounts: Object.fromEntries([...eventReasonCounts.entries()].sort()),
	unresolvedEventSamples,
	note: 'Comparison is diagnostic only. Per-game 0.44 box estimator is fractional; this event counter counts whole possessions and preserves unresolved sequences.',
}, null, 2));
db.close();
