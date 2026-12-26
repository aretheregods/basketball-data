/**
 * @file export_korisliiga_stints.mjs
 * @description Exports rebuilt Korisliiga lineup stints and per-game audit rows
 * from the Sportradar widget supplement captures. The Python build script loads
 * the JSON into the isolated analysis database and applies the frozen repair rules.
 *
 * Usage (from the basketball-data directory):
 *   node scripts/export_korisliiga_stints.mjs \
 *     --db ../local-artifacts/research-sql/extended/KORISLIIGA.sqlite \
 *     --supplement-dir ../local-artifacts/research-sql/korisliiga-analysis/korisliiga-widget-supplement \
 *     --out /tmp/korisliiga-stints.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	extractKorisliigaWidgetStarterContext,
	korisliigaPlayerIds,
	transformKorisliigaPbp
} from '../src/scrapers/europe/pbp/KorisliigaPbpTransformer.mjs';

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

function readDocument(filePath) {
	if (!fs.existsSync(filePath)) return { document: null, error: 'file missing' };
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
		if (!parsed || typeof parsed !== 'object' || !('data' in parsed)) {
			return { document: null, error: 'response missing data member' };
		}
		return { document: parsed, error: null };
	} catch (error) {
		return { document: null, error: `${error.name}: ${error.message}` };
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

function starterCount(statisticsDocument, side) {
	const base = statisticsDocument?.data?.statistics?.data?.base;
	const persons = base?.[side]?.persons;
	if (!Array.isArray(persons)) return 0;
	const playerGroup = persons.find(
		(group) => String(group?.label || '').toLowerCase() === 'players'
	);
	const rows = Array.isArray(playerGroup?.rows) ? playerGroup.rows : [];
	return rows.filter((row) => row && row.starter === true).length;
}

function fixtureScores(fixtureDocument) {
	const fixture =
		fixtureDocument?.data?.banner?.fixture || fixtureDocument?.data?.fixture || {};
	const competitors = Array.isArray(fixture.competitors) ? fixture.competitors : [];
	const home = competitors.find((team) => team?.isHome === true);
	const away = competitors.find((team) => team?.isHome === false);
	const homeEntityId = String(home?.entityId || '');
	const awayEntityId = String(away?.entityId || '');
	const periodScores = new Map();
	const periodData = Array.isArray(fixtureDocument?.data?.periodData)
		? fixtureDocument.data.periodData
		: [];
	for (const period of periodData) {
		const periodId = Number(period?.periodId);
		if (!Number.isFinite(periodId) || periodId <= 0) continue;
		const scoreMap = period?.teamScore;
		if (!scoreMap || typeof scoreMap !== 'object') continue;
		const homeScore = Number(scoreMap[homeEntityId]);
		const awayScore = Number(scoreMap[awayEntityId]);
		if (Number.isFinite(homeScore) && Number.isFinite(awayScore)) {
			periodScores.set(periodId, { home: homeScore, away: awayScore });
		}
	}
	return {
		homeEntityId,
		awayEntityId,
		periodScores
	};
}

function scheduleFixtureId(scheduleDir, season, game) {
	const publicId = String(game.game_id).slice(`F${season}_`.length);
	const filePath = path.join(scheduleDir, `schedule_korisliiga_${season}.json`);
	if (!fs.existsSync(filePath)) return null;
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
		const match = (parsed.games || []).find(
			(entry) => String(entry?.game_public_id || '') === publicId
		);
		const canonicalId = String(match?.game_canonical_id || '');
		const fixtureMatch = canonicalId.match(/^sr:game:(.+)$/);
		return fixtureMatch ? fixtureMatch[1] : null;
	} catch {
		return null;
	}
}

function auditGame(game, roster, rawFiles, options) {
	const fixtureRead = readDocument(rawFiles.fixture);
	const pbpRead = readDocument(rawFiles.pbp);
	const statisticsRead = readDocument(rawFiles.statistics);
	const missing = [];
	if (fixtureRead.document === null) missing.push(`fixture: ${fixtureRead.error}`);
	if (pbpRead.document === null) missing.push(`pbp: ${pbpRead.error}`);
	if (statisticsRead.document === null) {
		missing.push(`statistics: ${statisticsRead.error}`);
	}
	const baseAudit = {
		gameId: game.game_id,
		season: String(game.season),
		gameDate: game.game_date,
		homeTeamId: String(game.home_team_id),
		awayTeamId: String(game.away_team_id),
		homeScore: Number(game.home_score),
		awayScore: Number(game.away_score),
		buildStatus: 'built',
		buildReason: null,
		eventsCount: 0,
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
		const unavailable = options.unavailableGameIds.has(game.game_id);
		const scheduleId = scheduleFixtureId(
			options.scheduleDir,
			String(game.season),
			game
		);
		if (unavailable || !scheduleId) {
			return {
				audit: {
					...baseAudit,
					buildStatus: 'excluded_no_provider_source',
					buildReason: unavailable
						? 'legacy g:game ID only; no widget fixture ID and no provider event feed'
						: 'no widget fixture ID in schedule; legacy provider source only'
				},
				stints: []
			};
		}
		return {
			audit: {
				...baseAudit,
				buildStatus: 'excluded_no_capture',
				buildReason: missing.join('; ')
			},
			stints: []
		};
	}
	if (!Array.isArray(roster) || roster.length === 0) {
		return {
			audit: {
				...baseAudit,
				buildStatus: 'excluded_missing_roster',
				buildReason: 'no same-game player_game_stats roster'
			},
			stints: []
		};
	}
	const fixtureDocument = fixtureRead.document;
	const pbpDocument = pbpRead.document;
	const statisticsDocument = statisticsRead.document;
	const fixtureId = options.fixtureId;
	const startersHome = starterCount(statisticsDocument, 'home');
	const startersAway = starterCount(statisticsDocument, 'away');
	const teams = {
		homeTeamId: String(game.home_team_id),
		awayTeamId: String(game.away_team_id),
		homeTeamName: String(game.home_team_name || ''),
		awayTeamName: String(game.away_team_name || '')
	};
	const rawPayload = {
		gameId: game.game_id,
		competitionId: `KORISLIIGA${game.season}`,
		seasonYear: String(game.season),
		source: 'sportradar_widget_pbp',
		providerFixtureId: fixtureId,
		providerResponse: pbpDocument,
		providerStatistics: statisticsDocument
	};
	const starterContext = extractKorisliigaWidgetStarterContext(rawPayload);
	if (!starterContext) {
		return {
			audit: {
				...baseAudit,
				buildStatus: 'excluded_invalid_starters',
				buildReason: 'widget statistics tab did not give an exact declared five per side',
				startersHome,
				startersAway
			},
			stints: []
		};
	}
	const playerIdById = korisliigaPlayerIds(rawPayload, roster);
	const transformed = transformKorisliigaPbp(
		game.game_id,
		rawPayload,
		starterContext,
		playerIdById
	);
	if (transformed.events.length === 0) {
		return {
			audit: {
				...baseAudit,
				buildStatus: 'excluded_no_events',
				buildReason: 'widget PBP periodData has no events',
				startersHome,
				startersAway
			},
			stints: []
		};
	}
	const homeRosterIds = new Set(
		roster
			.filter((player) => String(player.team_id) === teams.homeTeamId)
			.map((player) => String(player.player_id))
	);
	const awayRosterIds = new Set(
		roster
			.filter((player) => String(player.team_id) === teams.awayTeamId)
			.map((player) => String(player.player_id))
	);
	const allRosterIds = new Set([...homeRosterIds, ...awayRosterIds]);
	const fixtureInfo = fixtureScores(fixtureDocument);
	const periodScores = fixtureInfo.periodScores;
	const pointsByPeriod = new Map();
	let maxPeriod = 0;
	const stints = [];
	for (let index = 0; index < transformed.stints.length; index++) {
		const stint = transformed.stints[index];
		const period = Number(stint.period);
		if (period > maxPeriod) maxPeriod = period;
		const homeLineup = parseLineup(stint.home_lineup_hash);
		const awayLineup = parseLineup(stint.away_lineup_hash);
		const lineupValid =
			validFive(homeLineup, homeRosterIds) && validFive(awayLineup, awayRosterIds);
		const duration = Number(stint.duration_seconds) || 0;
		const homePts = Number(stint.home_pts) || 0;
		const awayPts = Number(stint.away_pts) || 0;
		stints.push({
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
		});
		const current = pointsByPeriod.get(period) || { home: 0, away: 0 };
		current.home += homePts;
		current.away += awayPts;
		pointsByPeriod.set(period, current);
	}
	const positive = stints.filter((stint) => stint.duration_seconds > 0);
	const zero = stints.filter((stint) => stint.duration_seconds <= 0);
	const invalidPositive = positive.length - positive.filter((stint) => stint.lineup_valid === 1).length;
	const sumHome = stints.reduce((total, stint) => total + stint.home_pts, 0);
	const sumAway = stints.reduce((total, stint) => total + stint.away_pts, 0);
	const actualDuration = stints.reduce((total, stint) => total + stint.duration_seconds, 0);
	const overtimePeriods =
		maxPeriod <= 4 ? 0 : maxPeriod <= 10 ? maxPeriod - 4 : maxPeriod - 10;
	const expectedDuration = maxPeriod <= 0 ? 0 : 2400 + overtimePeriods * 300;
	const durationMatches = Math.abs(actualDuration - expectedDuration) <= 0.5 ? 1 : 0;
	const finalScoreMatches =
		sumHome === baseAudit.homeScore && sumAway === baseAudit.awayScore ? 1 : 0;
	let periodScoreMismatch = 0;
	const periodScoresChecked = periodScores.size > 0 ? 1 : 0;
	if (periodScoresChecked) {
		for (const [period, expectedScore] of periodScores.entries()) {
			const got = pointsByPeriod.get(period) || { home: 0, away: 0 };
			if (got.home !== expectedScore.home || got.away !== expectedScore.away) {
				periodScoreMismatch = 1;
			}
		}
		for (const period of pointsByPeriod.keys()) {
			if (!periodScores.has(period)) periodScoreMismatch = 1;
		}
	}
	const lineupAnomaly = invalidPositive > 0 ? 1 : 0;
	const unmatchedProviderPlayers = Array.from(playerIdById.values()).filter(
		(playerId) => !allRosterIds.has(String(playerId))
	).length;
	const audit = {
		...baseAudit,
		eventsCount: transformed.events.length,
		startersHome,
		startersAway,
		stintsCount: stints.length,
		positiveDurationStints: positive.length,
		zeroDurationStints: zero.length,
		validPositiveStints: positive.length - invalidPositive,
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
		identitySummary: {
			rosterPlayers: roster.length,
			providerPlayers: playerIdById.size,
			unmatchedProviderPlayers
		}
	};
	return { audit, stints };
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const db = new DatabaseSync(path.resolve(args.db), { readOnly: true });
	const supplementDir = path.resolve(args['supplement-dir']);
	const scheduleDir = path.resolve(
		args['schedule-dir'] || path.join(supplementDir, '..', '..', '..', '..', 'basketball-data', 'data', 'raw', 'europe')
	);
	const rawDir = path.join(supplementDir, 'raw');
	const manifestPath = path.join(supplementDir, 'supplement_manifest.json');
	const unavailableGameIds = new Set();
	if (fs.existsSync(manifestPath)) {
		try {
			const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
			for (const item of manifest.unavailableGames || []) {
				if (item?.gameId) unavailableGameIds.add(String(item.gameId));
			}
		} catch {
			// An unreadable manifest is handled by the per-game raw-file checks.
		}
	}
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
	const statusCounts = {};
	for (let index = 0; index < games.length; index++) {
		const game = games[index];
		const roster = rosterStatement
			.all(game.game_id)
			.filter(
				(row) =>
					!String(row.player_id).endsWith('_team') &&
					String(row.player_name || '').toLowerCase() !== 'team/bench'
			)
			.map((row) => ({
				player_id: String(row.player_id),
				team_id: String(row.team_id),
				player_name: String(row.player_name || '')
			}));
		const fixtureId = scheduleFixtureId(scheduleDir, String(game.season), game);
		const rawFiles = {
			fixture: path.join(rawDir, `${game.game_id}_fixture.json`),
			pbp: path.join(rawDir, `${game.game_id}_pbp.json`),
			statistics: path.join(rawDir, `${game.game_id}_statistics.json`)
		};
		const result = auditGame(game, roster, rawFiles, {
			scheduleDir,
			unavailableGameIds,
			fixtureId
		});
		const status = result.audit.buildStatus;
		statusCounts[status] = (statusCounts[status] || 0) + 1;
		gameAudits.push(result.audit);
		for (const stint of result.stints) allStints.push(stint);
		if ((index + 1) % 200 === 0) {
			console.error(`exported ${index + 1}/${games.length} games, stints=${allStints.length}`);
		}
	}
	db.close();
	const output = {
		generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
		gameCount: games.length,
		statusCounts,
		stints: allStints,
		gameAudits
	};
	fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
	fs.writeFileSync(path.resolve(args.out), JSON.stringify(output));
	console.error(
		`export complete: games=${games.length} status=${JSON.stringify(statusCounts)} stints=${allStints.length}`
	);
}

main();
