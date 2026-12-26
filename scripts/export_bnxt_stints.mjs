/**
 * @file export_bnxt_stints.mjs
 * @description Exports rebuilt BNXT lineup stints and per-game audit rows from
 * the Sportpress supplement captures. The Python build script loads the JSON
 * into the isolated analysis database and applies the frozen repair rules.
 *
 * Usage (from the basketball-data directory):
 *   node scripts/export_bnxt_stints.mjs \
 *     --db ../local-artifacts/research-sql/extended/BNXT.sqlite \
 *     --supplement-dir ../local-artifacts/research-sql/bnxt-analysis/bnxt-league-supplement \
 *     --out /tmp/bnxt-stints.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transformBnxtPbp } from '../src/scrapers/europe/pbp/BnxtPbpTransformer.mjs';
import {
	createBnxtAliasResolver,
	resolveBnxtPbpIdentities
} from '../src/scrapers/europe/pbp/BnxtPbpIdentityResolver.mjs';

function parseArgs(argv) {
	const args = {};
	for (let index = 0; index < argv.length; index++) {
		const key = argv[index];
		if (key.startsWith('--')) {
			args[key.slice(2)] = argv[index + 1];
			index++;
		}
	}
	for (const required of ['db', 'supplement-dir', 'out']) {
		if (!args[required]) throw new Error(`missing required argument --${required}`);
	}
	return args;
}

function readData(filePath) {
	if (!fs.existsSync(filePath)) return { data: null, error: 'file missing' };
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
		if (!parsed || typeof parsed !== 'object' || !('data' in parsed)) {
			return { data: null, error: 'response missing data member' };
		}
		return { data: parsed.data, error: null };
	} catch (error) {
		return { data: null, error: `${error.name}: ${error.message}` };
	}
}

function parseLineup(serialized) {
	try {
		const parsed = JSON.parse(serialized || '[]');
		return Array.isArray(parsed) ? parsed.map((value) => String(value)) : [];
	} catch {
		return [];
	}
}

function validFive(lineup, rosterIds) {
	return (
		lineup.length === 5 &&
		new Set(lineup).size === 5 &&
		lineup.every((player) => player !== '' && rosterIds.has(player))
	);
}

function starterCount(boxscore, isHome) {
	if (!Array.isArray(boxscore)) return 0;
	const team = boxscore.find((row) => {
		if (!row || typeof row !== 'object') return false;
		const flag = row.is_home;
		const home = flag === true || flag === 1 || flag === '1';
		const away = flag === false || flag === 0 || flag === '0';
		return isHome ? home : away;
	});
	if (!team || !Array.isArray(team.players)) return 0;
	return team.players.filter(
		(player) => player && (player.starter === true || player.starter === 1)
	).length;
}

function boxPlayerCount(boxscore, isHome) {
	if (!Array.isArray(boxscore)) return 0;
	const team = boxscore.find((row) => {
		if (!row || typeof row !== 'object') return false;
		const flag = row.is_home;
		const home = flag === true || flag === 1 || flag === '1';
		const away = flag === false || flag === 0 || flag === '0';
		return isHome ? home : away;
	});
	return team && Array.isArray(team.players) ? team.players.length : 0;
}

function schedulePeriodScores(schedule) {
	const result = new Map();
	if (!schedule || !Array.isArray(schedule.competitors)) return result;
	for (const competitor of schedule.competitors) {
		if (!competitor || typeof competitor !== 'object') continue;
		const side = Number(competitor.side);
		if (side !== 1 && side !== 2) continue;
		for (const row of competitor.period_scores || []) {
			const period = Number(row?.period_id);
			if (!Number.isFinite(period) || period <= 0) continue;
			const current = result.get(period) || { home: null, away: null };
			const score = Number(row?.score);
			if (!Number.isFinite(score)) continue;
			if (side === 1) current.home = score;
			if (side === 2) current.away = score;
			result.set(period, current);
		}
	}
	return result;
}

function madeShotPoints(eventCode, subCode) {
	if (Number(eventCode) !== 1000) return 0;
	const sub = Number(subCode);
	if (sub === 0 || sub === 1 || sub === 2 || sub === 5) return 2;
	if (sub === 3) return 3;
	if (sub === 4) return 1;
	return 0;
}

// Reconstruct each film row's cumulative score from the schedule period scores
// and made-shot event codes. Provider substitution rows sometimes carry a
// score from the end of a period at the period start, which would place all
// period points on a zero-duration intermediate stint. The raw capture is not
// edited; only the copy passed to the transformer gets consistent score fields.
function reconstructFilmScores(schedule, events) {
	if (!Array.isArray(events) || events.length === 0) {
		return { events: Array.isArray(events) ? events : [], correctedRows: 0 };
	}
	const periodScores = new Map();
	for (const competitor of schedule?.competitors || []) {
		if (!competitor || typeof competitor !== 'object') continue;
		const side = Number(competitor.side);
		if (side !== 1 && side !== 2) continue;
		for (const row of competitor.period_scores || []) {
			const period = Number(row?.period_id);
			const score = Number(row?.score);
			if (!Number.isFinite(period) || period <= 0 || !Number.isFinite(score)) continue;
			const current = periodScores.get(period) || { home: 0, away: 0 };
			if (side === 1) current.home = score;
			if (side === 2) current.away = score;
			periodScores.set(period, current);
		}
	}
	if (periodScores.size === 0) return { events, correctedRows: 0 };
	const startFor = (period) => {
		let home = 0;
		let away = 0;
		for (const [candidate, score] of periodScores.entries()) {
			if (candidate >= period) continue;
			home += score.home;
			away += score.away;
		}
		return { home, away };
	};
	const byPeriod = new Map();
	events.forEach((event, index) => {
		const period = Number(event?.period || 1);
		if (!byPeriod.has(period)) byPeriod.set(period, []);
		byPeriod.get(period).push({ event, index });
	});
	const output = events.slice();
	let correctedRows = 0;
	for (const [period, items] of byPeriod.entries()) {
		const ordered = items.slice().sort((left, right) => {
			const leftClock = Number(left.event?.minute || 0) * 60 + Number(left.event?.second || 0);
			const rightClock = Number(right.event?.minute || 0) * 60 + Number(right.event?.second || 0);
			if (leftClock !== rightClock) return leftClock - rightClock;
			const leftOrder = Number(left.event?.order ?? left.index);
			const rightOrder = Number(right.event?.order ?? right.index);
			return leftOrder - rightOrder;
		});
		const start = startFor(period);
		let runningHome = start.home;
		let runningAway = start.away;
		for (const { event, index } of ordered) {
			const points = madeShotPoints(event?.event_code, event?.event_subcode);
			if (points > 0) {
				if (Boolean(event?.is_home)) runningHome += points;
				else runningAway += points;
			}
			if (event?.current_home_score !== runningHome || event?.current_away_score !== runningAway) {
				correctedRows++;
			}
			output[index] = {
				...event,
				current_home_score: runningHome,
				current_away_score: runningAway
			};
		}
	}
	return { events: output, correctedRows };
}

function auditGame(game, roster, rawFiles, supplementDir) {
	const scheduleDoc = readData(rawFiles.schedule);
	const boxDoc = readData(rawFiles.boxscore);
	const filmDoc = readData(rawFiles.film);
	const missing = [];
	if (scheduleDoc.data === null) missing.push(`schedule: ${scheduleDoc.error}`);
	if (boxDoc.data === null) missing.push(`boxscore: ${boxDoc.error}`);
	if (filmDoc.data === null) missing.push(`film: ${filmDoc.error}`);
	const baseAudit = {
		gameId: game.game_id,
		season: game.season,
		gameDate: game.game_date,
		homeTeamId: game.home_team_id,
		awayTeamId: game.away_team_id,
		homeScore: Number(game.home_score),
		awayScore: Number(game.away_score),
		buildStatus: 'built',
		buildReason: null,
		eventsCount: 0,
		boxPlayersHome: 0,
		boxPlayersAway: 0,
		startersHome: 0,
		startersAway: 0,
		stintsCount: 0,
		positiveDurationStints: 0,
		zeroDurationStints: 0,
		validPositiveStints: 0,
		invalidPositiveStints: 0,
		maxPeriod: 0,
		expectedDurationSeconds: 0,
		actualDurationSeconds: 0,
		durationMatches: 0,
		sumHomePts: 0,
		sumAwayPts: 0,
		finalScoreMatches: 0,
		periodScoresChecked: 0,
		periodScoreMismatch: 0,
		lineupAnomaly: 0,
		identitySummary: {}
	};
	if (missing.length > 0) {
		return { audit: { ...baseAudit, buildStatus: 'excluded_no_capture', buildReason: missing.join('; ') }, stints: [] };
	}
	if (!Array.isArray(roster) || roster.length === 0) {
		return { audit: { ...baseAudit, buildStatus: 'excluded_missing_roster', buildReason: 'no same-game player_game_stats roster' }, stints: [] };
	}
	const schedule = scheduleDoc.data;
	const boxscore = boxDoc.data;
	const events = filmDoc.data;
	const filmEvents = Array.isArray(events) ? events : [];
	const reconstructed = reconstructFilmScores(schedule, filmEvents);
	const leagueEvents = reconstructed.events;
	const boxHomeStarters = starterCount(boxscore, true);
	const boxAwayStarters = starterCount(boxscore, false);
	const teams = {
		homeTeamId: String(game.home_team_id),
		awayTeamId: String(game.away_team_id),
		homeTeamName: String(game.home_team_name || ''),
		awayTeamName: String(game.away_team_name || '')
	};
	const homeRosterIds = new Set(
		roster.filter((player) => String(player.team_id) === teams.homeTeamId).map((player) => String(player.player_id))
	);
	const awayRosterIds = new Set(
		roster.filter((player) => String(player.team_id) === teams.awayTeamId).map((player) => String(player.player_id))
	);
	const resolver = createBnxtAliasResolver(roster, teams);
	const rawPayload = {
		gameId: game.game_id,
		competitionId: `BNXT${game.season}`,
		seasonYear: game.season,
		source: 'bnxt_league',
		data: { schedule, boxscore, events: leagueEvents }
	};
	const transformed = transformBnxtPbp(game.game_id, rawPayload, teams, resolver);
	const resolved = resolveBnxtPbpIdentities(
		game.game_id,
		transformed.events,
		transformed.stints,
		roster,
		teams
	);
	const periodScores = schedulePeriodScores(schedule);
	const pointsByPeriod = new Map();
	for (const event of transformed.events) {
		const period = Number(event.period);
		if (period > baseAudit.maxPeriod) baseAudit.maxPeriod = period;
	}
	let maxPeriod = 0;
	const stints = [];
	const outputStints = [];
	for (let index = 0; index < resolved.stints.length; index++) {
		const stint = resolved.stints[index];
		const period = Number(stint.period);
		if (period > maxPeriod) maxPeriod = period;
		const homeLineup = parseLineup(stint.home_lineup_hash);
		const awayLineup = parseLineup(stint.away_lineup_hash);
		const lineupValid =
			validFive(homeLineup, homeRosterIds) && validFive(awayLineup, awayRosterIds);
		const duration = Number(stint.duration_seconds) || 0;
		const homePts = Number(stint.home_pts) || 0;
		const awayPts = Number(stint.away_pts) || 0;
		const row = {
			stint_id: String(stint.stint_id),
			game_id: String(stint.game_id || game.game_id),
			competition_id: String(stint.competition_id || rawPayload.competitionId),
			season: String(game.season),
			period,
			stint_order: index + 1,
			start_clock: String(stint.start_clock || ''),
			end_clock: String(stint.end_clock || ''),
			duration_seconds: duration,
			home_lineup_hash: stint.home_lineup_hash,
			away_lineup_hash: stint.away_lineup_hash,
			home_pts: homePts,
			away_pts: awayPts,
			possessions: Number(stint.possessions) || 0,
			lineup_valid: lineupValid ? 1 : 0
		};
		stints.push(row);
		outputStints.push(row);
		const current = pointsByPeriod.get(period) || { home: 0, away: 0 };
		current.home += homePts;
		current.away += awayPts;
		pointsByPeriod.set(period, current);
	}
	const positive = stints.filter((stint) => stint.duration_seconds > 0);
	const zero = stints.filter((stint) => stint.duration_seconds <= 0);
	const validPositive = positive.filter((stint) => stint.lineup_valid === 1);
	const invalidPositive = positive.length - validPositive.length;
	const sumHome = stints.reduce((total, stint) => total + stint.home_pts, 0);
	const sumAway = stints.reduce((total, stint) => total + stint.away_pts, 0);
	const actualDuration = stints.reduce((total, stint) => total + stint.duration_seconds, 0);
	const expectedDuration = maxPeriod <= 0 ? 0 : (maxPeriod <= 4 ? 2400 : 2400 + (maxPeriod - 4) * 300);
	const durationMatches = Math.abs(actualDuration - expectedDuration) <= 0.5 ? 1 : 0;
	const finalScoreMatches = sumHome === baseAudit.homeScore && sumAway === baseAudit.awayScore ? 1 : 0;
	let periodScoreMismatch = 0;
	const periodScoresChecked = periodScores.size > 0 ? 1 : 0;
	if (periodScoresChecked) {
		for (const [period, expectedScore] of periodScores.entries()) {
			const got = pointsByPeriod.get(period) || { home: 0, away: 0 };
			if (
				(expectedScore.home !== null && got.home !== expectedScore.home) ||
				(expectedScore.away !== null && got.away !== expectedScore.away)
			) {
				periodScoreMismatch = 1;
			}
		}
		for (const period of pointsByPeriod.keys()) {
			if (!periodScores.has(period)) periodScoreMismatch = 1;
		}
	}
	const lineupAnomaly = invalidPositive > 0 ? 1 : 0;
	const audit = {
		...baseAudit,
		eventsCount: transformed.events.length,
		boxPlayersHome: boxPlayerCount(boxscore, true),
		boxPlayersAway: boxPlayerCount(boxscore, false),
		startersHome: boxHomeStarters,
		startersAway: boxAwayStarters,
		boxStartersHome: boxHomeStarters,
		boxStartersAway: boxAwayStarters,
		stintsCount: stints.length,
		positiveDurationStints: positive.length,
		zeroDurationStints: zero.length,
		validPositiveStints: validPositive.length,
		invalidPositiveStints: invalidPositive,
		maxPeriod,
		expectedDurationSeconds: expectedDuration,
		actualDurationSeconds: Number(actualDuration.toFixed(3)),
		durationMatches,
		sumHomePts: sumHome,
		sumAwayPts: sumAway,
		finalScoreMatches,
		periodScoresChecked,
		periodScoreMismatch,
		lineupAnomaly,
		scoreRowsReconstructed: reconstructed.correctedRows,
		identitySummary: resolved.summary
	};
	return { audit, stints: outputStints };
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const db = new DatabaseSync(path.resolve(args.db), { readOnly: true });
	const supplementDir = path.resolve(args['supplement-dir']);
	const rawDir = path.join(supplementDir, 'raw');
	const games = db
		.prepare(
			`SELECT g.id AS game_id, CAST(g.season_id AS TEXT) AS season,
			        g.game_date, CAST(g.home_team_id AS TEXT) AS home_team_id,
			        CAST(g.away_team_id AS TEXT) AS away_team_id,
			        g.home_score, g.away_score,
			        th.canonical_name AS home_team_name,
			        ta.canonical_name AS away_team_name
			 FROM games g
			 JOIN teams th ON th.id = g.home_team_id
			 JOIN teams ta ON ta.id = g.away_team_id
			 WHERE COALESCE(g.is_special_event, 0) = 0
			   AND g.game_state = 'final'
			   AND g.home_score IS NOT NULL
			   AND g.away_score IS NOT NULL
			 ORDER BY g.game_date, g.id`
		)
		.all();
	const rosterStatement = db.prepare(
		`SELECT CAST(player_id AS TEXT) AS player_id,
		        CAST(team_id AS TEXT) AS team_id,
		        player_name
		 FROM player_game_stats
		 WHERE game_id = ?`
	);
	const allStints = [];
	const gameAudits = [];
	let built = 0;
	let excludedNoCapture = 0;
	let excludedMissingRoster = 0;
	for (let index = 0; index < games.length; index++) {
		const game = games[index];
		const roster = rosterStatement
			.all(game.game_id)
			.map((row) => ({
				player_id: String(row.player_id),
				team_id: String(row.team_id),
				player_name: String(row.player_name || '')
			}));
		const rawFiles = {
			schedule: path.join(rawDir, `${game.game_id}_schedule.json`),
			boxscore: path.join(rawDir, `${game.game_id}_boxscore.json`),
			film: path.join(rawDir, `${game.game_id}_film.json`)
		};
		const result = auditGame(game, roster, rawFiles, supplementDir);
		if (result.audit.buildStatus === 'built') built++;
		else if (result.audit.buildStatus === 'excluded_no_capture') excludedNoCapture++;
		else if (result.audit.buildStatus === 'excluded_missing_roster') excludedMissingRoster++;
		gameAudits.push(result.audit);
		for (const stint of result.stints) allStints.push(stint);
		if (result.stints.length > 0) {
			// Stints are accumulated below in chronological game order.
		}
		if ((index + 1) % 100 === 0) {
			console.error(`exported ${index + 1}/${games.length} games, stints=${allStints.length}`);
		}
	}
	db.close();
	const output = {
		generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
		gameCount: games.length,
		builtGames: built,
		excludedNoCapture,
		excludedMissingRoster,
		stints: allStints,
		gameAudits
	};
	fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
	fs.writeFileSync(path.resolve(args.out), JSON.stringify(output));
	console.error(
		`export complete: games=${games.length} built=${built} noCapture=${excludedNoCapture} missingRoster=${excludedMissingRoster} stints=${allStints.length}`
	);
}

main();
