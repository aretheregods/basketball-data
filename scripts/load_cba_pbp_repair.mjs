#!/usr/bin/env node
// Loads repaired CBA PBP events and stints into a target catalog. The raw archive is
// read-only; the target database is updated in one transaction for the selected games.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { transformCbaPbp } from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const DEFAULT_DATABASE = path.join(REPO_ROOT, 'local-artifacts/research-sql/extended/CBA.sqlite');
const GAME_SECONDS = 2400.0;

/**
 * @description Builds full box-score lineup context and player targets for one game.
 * @param {DatabaseSync} db - Open catalog.
 * @param {string} gameId - Game ID.
 * @param {string} homeTeamId - Catalog home team ID.
 * @param {string} awayTeamId - Catalog away team ID.
 * @returns {{startersComplete: boolean, context: Record<string, any>|null, roster: {home: string[], away: string[]}}} Lineup context
 */
function buildLineupContext(db, gameId, homeTeamId, awayTeamId) {
	const rows = db.prepare(
		'SELECT player_id, team_id, start_position, up_time, plus_minus FROM player_game_stats WHERE game_id = ?',
	).all(gameId);
	const roster = { home: [], away: [] };
	const starters = { home: [], away: [] };
	const statsByPlayer = new Map();
	for (const row of rows) {
		const playerId = String(row.player_id);
		const teamId = String(row.team_id);
		const side = teamId === String(homeTeamId) ? 'home' : teamId === String(awayTeamId) ? 'away' : null;
		if (!side || playerId.endsWith('_team')) continue;
		if (!roster[side].includes(playerId)) roster[side].push(playerId);
		if (String(row.start_position ?? '').trim() && !starters[side].includes(playerId)) {
			starters[side].push(playerId);
		}
		if (row.up_time === null || row.up_time === undefined || row.plus_minus === null || row.plus_minus === undefined) continue;
		const upTime = Number(row.up_time);
		const plusMinus = Number(row.plus_minus);
		if (Number.isFinite(upTime) && Number.isFinite(plusMinus)) {
			statsByPlayer.set(playerId, { upTime, plusMinus });
		}
	}
	const validSize = (list) => list.length === 5 && new Set(list).size === 5;
	const startersComplete = validSize(starters.home) && validSize(starters.away);
	return {
		startersComplete,
		context: startersComplete ? {
			home: starters.home,
			away: starters.away,
			rosterByTeam: {
				[String(homeTeamId)]: roster.home,
				[String(awayTeamId)]: roster.away,
			},
			rosterBySide: { home: roster.home, away: roster.away },
			statsByPlayer,
		} : null,
		roster,
	};
}

/**
 * @description Collects the transformed rows for all eligible raw games in one season.
 * @param {string} databasePath - Target catalog path.
 * @param {string} season - Season start year.
 * @param {string} cutoff - Latest allowed game date.
 * @returns {{games: number, events: number, stints: number, fiveValidSeconds: number, rows: Array<Record<string, any>>}} Plan
 */
function planLoad(databasePath, season, cutoff) {
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const rawDirectory = path.join(REPO_ROOT, 'basketball-data/data/raw/cba/pbp', String(season));
		const files = fs.existsSync(rawDirectory)
			? fs.readdirSync(rawDirectory).filter((name) => name.endsWith('.json')).sort() : [];
		const gameQuery = db.prepare(
			'SELECT id, home_team_id, away_team_id, home_score, away_score, game_date, game_state, is_special_event FROM games WHERE id = ?',
		);
		const rows = [];
		let events = 0;
		let stints = 0;
		let fiveValidSeconds = 0;
		let games = 0;
		for (const file of files) {
			const gameId = path.basename(file, '.json');
			const game = gameQuery.get(gameId);
			if (!game || String(game.game_state) !== 'final' || Number(game.is_special_event ?? 0) === 1) continue;
			if (game.home_score === null || game.away_score === null) continue;
			if (cutoff && String(game.game_date) > cutoff) continue;
			const capture = JSON.parse(fs.readFileSync(path.join(rawDirectory, file), 'utf8'));
			const lineup = buildLineupContext(db, gameId, String(game.home_team_id), String(game.away_team_id));
			if (!lineup.startersComplete) throw new Error(`${gameId}: complete five-per-side starters are required`);
			const transformed = transformCbaPbp(gameId, capture, `CBA${season}`, lineup.context);
			const stintHome = transformed.stints.reduce((sum, stint) => sum + Number(stint.home_pts ?? 0), 0);
			const stintAway = transformed.stints.reduce((sum, stint) => sum + Number(stint.away_pts ?? 0), 0);
			if (stintHome !== Number(game.home_score) || stintAway !== Number(game.away_score)) {
				throw new Error(`${gameId}: stint score ${stintHome}-${stintAway} does not match ${game.home_score}-${game.away_score}`);
			}
			let validSeconds = 0;
			for (const stint of transformed.stints) {
				const duration = Number(stint.duration_seconds);
				if (!(duration > 0)) continue;
				const home = JSON.parse(String(stint.home_lineup_hash));
				const away = JSON.parse(String(stint.away_lineup_hash));
				const validFive = (list, roster) => Array.isArray(list) && list.length === 5
					&& new Set(list).size === 5 && list.every((playerId) => roster.includes(String(playerId)));
				if (validFive(home, lineup.roster.home) && validFive(away, lineup.roster.away)) validSeconds += duration;
			}
			games += 1;
			events += transformed.events.length;
			stints += transformed.stints.length;
			fiveValidSeconds += Math.min(validSeconds, GAME_SECONDS);
			rows.push({ gameId, events: transformed.events, stints: transformed.stints });
		}
		return { games, events, stints, fiveValidSeconds, rows };
	} finally {
		db.close();
	}
}

/**
 * @description Loads repaired PBP rows into the target catalog in one transaction.
 * @param {Object} options - Loader options
 * @param {string} [options.databasePath] - Target catalog path
 * @param {string} [options.season='2026'] - Season start year
 * @param {string} [options.cutoff='2026-12-15'] - Latest game date to load
 * @param {boolean} [options.dryRun=false] - Plan without writing
 * @returns {Record<string, any>} Load report
 */
export function loadCbaPbpRepair(options = {}) {
	const databasePath = path.resolve(options.databasePath ?? DEFAULT_DATABASE);
	const season = String(options.season ?? '2026');
	const cutoff = String(options.cutoff ?? '2026-12-15');
	const dryRun = Boolean(options.dryRun);
	const plan = planLoad(databasePath, season, cutoff);
	const report = {
		databasePath,
		season,
		cutoff,
		dryRun,
		games: plan.games,
		events: plan.events,
		stints: plan.stints,
		fiveValidSeconds: Number(plan.fiveValidSeconds.toFixed(2)),
		share: plan.games > 0
			? Number((plan.fiveValidSeconds / (plan.games * GAME_SECONDS)).toFixed(6)) : 0,
	};
	if (dryRun) return report;
	const db = new DatabaseSync(databasePath);
	try {
		const deleteEvents = db.prepare('DELETE FROM game_play_by_play WHERE game_id = ?');
		const deleteStints = db.prepare('DELETE FROM game_stints WHERE game_id = ?');
		const insertEvent = db.prepare(`
			INSERT OR REPLACE INTO game_play_by_play (
				event_id, game_id, competition_id, period, clock, seconds_remaining,
				game_seconds_remaining, event_type, sub_type, team_id, player_id,
				secondary_player_id, description, home_score, away_score, loc_x, loc_y,
				shot_distance, is_scoring_play
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		const insertStint = db.prepare(`
			INSERT OR REPLACE INTO game_stints (
				stint_id, game_id, competition_id, period, start_clock, end_clock,
				duration_seconds, home_lineup_hash, away_lineup_hash, home_pts,
				away_pts, possessions, possession_source
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		db.exec('BEGIN IMMEDIATE');
		try {
			for (const row of plan.rows) {
				deleteEvents.run(row.gameId);
				deleteStints.run(row.gameId);
				for (const event of row.events) {
					insertEvent.run(
						event.event_id, event.game_id, event.competition_id, event.period, event.clock,
						event.seconds_remaining, event.game_seconds_remaining, event.event_type,
						event.sub_type ?? null, event.team_id ?? null, event.player_id ?? null,
						event.secondary_player_id ?? null, event.description ?? null,
						event.home_score, event.away_score, event.loc_x ?? null, event.loc_y ?? null,
						event.shot_distance ?? null, event.is_scoring_play ?? 0,
					);
				}
				for (const stint of row.stints) {
					insertStint.run(
						stint.stint_id, stint.game_id, stint.competition_id, stint.period,
						stint.start_clock, stint.end_clock, stint.duration_seconds,
						stint.home_lineup_hash, stint.away_lineup_hash, stint.home_pts,
						stint.away_pts, stint.possessions, 'formula-estimate',
					);
				}
			}
			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
		report.loadedGames = db.prepare('SELECT COUNT(DISTINCT game_id) AS count FROM game_stints WHERE game_id LIKE ?')
			.get(`CBA${season}_%`).count;
		report.loadedEvents = db.prepare('SELECT COUNT(*) AS count FROM game_play_by_play WHERE game_id LIKE ?')
			.get(`CBA${season}_%`).count;
		report.loadedStints = db.prepare('SELECT COUNT(*) AS count FROM game_stints WHERE game_id LIKE ?')
			.get(`CBA${season}_%`).count;
		return report;
	} finally {
		db.close();
	}
}

const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (scriptPath && import.meta.url === pathToFileURL(scriptPath).href) {
	const args = process.argv.slice(2);
	const valueOf = (flag, fallback) => {
		const index = args.indexOf(flag);
		return index > -1 && args[index + 1] ? args[index + 1] : fallback;
	};
	const report = loadCbaPbpRepair({
		databasePath: valueOf('--databasePath', DEFAULT_DATABASE),
		season: valueOf('--season', '2026'),
		cutoff: valueOf('--cutoff', '2026-12-15'),
		dryRun: args.includes('--dry-run'),
	});
	console.log(JSON.stringify(report, null, 2));
}
