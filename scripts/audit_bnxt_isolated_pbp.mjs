#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function number(value) {
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/** Reconcile an isolated BNXT Stage 2 PBP output against its transformed catalog/box rows. */
export function auditBnxtIsolatedPbp(pbpPath, catalogPath) {
	const pbp = JSON.parse(fs.readFileSync(pbpPath, 'utf8'));
	const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
	const games = (catalog.europe_games || catalog.games || []).filter((game) => game.competition_id === 'bnxt' && game.game_state === 'final');
	const playersByGame = new Map();
	for (const player of catalog.players || []) playersByGame.set(String(player.game_id), [...(playersByGame.get(String(player.game_id)) || []), player]);
	const group = (rows) => {
		const result = new Map();
		for (const row of rows || []) result.set(String(row.game_id), [...(result.get(String(row.game_id)) || []), row]);
		return result;
	};
	const eventsByGame = group(pbp.events);
	const stintsByGame = group(pbp.stints);
	const gameReports = [];
	let actorRows = 0, rosterMappedActors = 0;
	let exact5v5 = 0, eligibleStints = 0, invalidLineupActors = 0;
	const playerMinuteErrors = [];
	for (const game of games) {
		const gameId = String(game.id);
		const events = eventsByGame.get(gameId) || [];
		const stints = stintsByGame.get(gameId) || [];
		const roster = playersByGame.get(gameId) || [];
		const rosterIds = new Set(roster.map((player) => String(player.player_id)));
		const terminal = events.at(-1);
		const eventScoreMatches = Boolean(terminal && number(terminal.home_score) === number(game.home_score) && number(terminal.away_score) === number(game.away_score));
		const stintHome = stints.reduce((sum, row) => sum + (number(row.home_pts) || 0), 0);
		const stintAway = stints.reduce((sum, row) => sum + (number(row.away_pts) || 0), 0);
		const stintScoreMatches = stints.length > 0 && stintHome === number(game.home_score) && stintAway === number(game.away_score);
		let regulationPeriods = 0, overtimePeriods = 0;
		for (const period of new Set(events.map((event) => Number(event.period)))) if (period <= 4) regulationPeriods++; else overtimePeriods++;
		const expectedSeconds = regulationPeriods * 600 + overtimePeriods * 300;
		const totalSeconds = stints.reduce((sum, row) => sum + Math.max(0, number(row.duration_seconds) || 0), 0);
		const durationMatches = expectedSeconds > 0 && Math.abs(totalSeconds - expectedSeconds) < 1;
		const exposure = new Map();
		let gameExact5v5 = 0, gameEligible = 0;
		let gameExact5v5Seconds = 0, gameUnresolvedLineupSeconds = 0;
		const gameMinuteErrors = [];
		for (const event of events) {
			if (!event.player_id) continue;
			actorRows++;
			if (rosterIds.has(String(event.player_id))) rosterMappedActors++;
			else invalidLineupActors++;
		}
		for (const stint of stints) {
			let home, away;
			try { home = JSON.parse(stint.home_lineup_hash || '[]'); away = JSON.parse(stint.away_lineup_hash || '[]'); } catch { home = []; away = []; }
			const validHome = home.length === 5 && new Set(home).size === 5 && home.every((id) => rosterIds.has(String(id)) && roster.find((player) => String(player.player_id) === String(id))?.team_id === game.home_team_id);
			const validAway = away.length === 5 && new Set(away).size === 5 && away.every((id) => rosterIds.has(String(id)) && roster.find((player) => String(player.player_id) === String(id))?.team_id === game.away_team_id);
			const seconds = Math.max(0, number(stint.duration_seconds) || 0);
			if (validHome && validAway) {
				gameExact5v5++; exact5v5++;
				gameExact5v5Seconds += seconds;
				// Elapsed player exposure is available even when the stint's possession
				// estimate is missing or invalid; keep the two readiness checks separate.
				if (seconds > 0) {
					for (const id of home) exposure.set(String(id), (exposure.get(String(id)) || 0) + seconds);
					for (const id of away) exposure.set(String(id), (exposure.get(String(id)) || 0) + seconds);
				}
				const usable = seconds > 0 && (number(stint.possessions) || 0) > 0 && number(stint.home_pts) !== null && number(stint.away_pts) !== null;
				if (usable) {
					gameEligible++; eligibleStints++;
				}
			} else {
				gameUnresolvedLineupSeconds += seconds;
			}
		}
		// Compare exposure only where this isolated transform has a PBP feed. For
		// games without PBP, zero reconstructed exposure is missing data, not zero.
		for (const player of events.length > 0 ? roster : []) {
			const match = String(player.min || '').match(/^(\d+):(\d{1,2})$/);
			const numericMinutes = number(player.min);
			const boxSeconds = match ? Number(match[1]) * 60 + Number(match[2])
				: numericMinutes !== null && numericMinutes >= 0 ? numericMinutes * 60 : null;
			if (boxSeconds === null) continue;
			const playedSeconds = exposure.get(String(player.player_id)) || 0;
			const minuteError = { gameId, player: player.player_name, difference: playedSeconds - boxSeconds };
			playerMinuteErrors.push(minuteError);
			gameMinuteErrors.push(minuteError);
		}
		gameReports.push({ gameId, eventRows: events.length, actorRows: events.filter((event) => event.player_id).length,
			eventScoreMatches, stintScoreMatches, durationMatches, expectedSeconds, totalSeconds,
			exact5v5Stints: gameExact5v5, usable5v5Stints: gameEligible, rosterPlayers: roster.length,
			exact5v5Seconds: gameExact5v5Seconds, unresolvedLineupSeconds: gameUnresolvedLineupSeconds,
			lineupCoveragePct: totalSeconds > 0 ? Number((100 * gameExact5v5Seconds / totalSeconds).toFixed(2)) : null,
			minuteRows: gameMinuteErrors.length,
			minuteMaeSeconds: gameMinuteErrors.length ? Number((gameMinuteErrors.reduce((sum, row) => sum + Math.abs(row.difference), 0) / gameMinuteErrors.length).toFixed(1)) : null,
			playersUnderBy60s: gameMinuteErrors.filter((row) => row.difference < -60).length,
			playersOverBy60s: gameMinuteErrors.filter((row) => row.difference > 60).length });
	}
	const abs = playerMinuteErrors.map((row) => Math.abs(row.difference)).sort((a, b) => a - b);
	return {
		auditVersion: 'bnxt-isolated-pbp-reconciliation-v1', pbpPath: path.resolve(pbpPath), catalogPath: path.resolve(catalogPath),
		summary: { catalogFinalGames: games.length, gamesWithPbp: gameReports.filter((game) => game.eventRows > 0).length,
			eventScoreMatches: gameReports.filter((game) => game.eventScoreMatches).length,
			stintScoreMatches: gameReports.filter((game) => game.stintScoreMatches).length,
			durationMatches: gameReports.filter((game) => game.durationMatches).length,
			actorRows, rosterMappedActors, actorsWithoutRosterMatch: invalidLineupActors,
			exact5v5Stints: exact5v5, usable5v5Stints: eligibleStints,
			playerMinuteRows: playerMinuteErrors.length,
			playerMinuteMaeSeconds: abs.length ? Number((abs.reduce((sum, value) => sum + value, 0) / abs.length).toFixed(1)) : null,
			playersOverBy60s: playerMinuteErrors.filter((row) => row.difference > 60).length,
			playersUnderBy60s: playerMinuteErrors.filter((row) => row.difference < -60).length },
		games: gameReports,
		minuteDifferenceExamples: [...playerMinuteErrors].sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference)).slice(0, 20),
	};
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const pbpPath = path.resolve(process.argv[2] || '/tmp/bnxt-identity-isolated-v2/europe/pbp/bnxt/2027/transformed.json');
	const catalogPath = path.resolve(process.argv[3] || 'data/transformed/europe/2027/transformed.json');
	console.log(JSON.stringify(auditBnxtIsolatedPbp(pbpPath, catalogPath), null, 2));
}
