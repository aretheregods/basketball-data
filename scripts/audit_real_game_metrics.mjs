#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { calculateMetrics, calculatePlayerFic40, opponentRosterMeanFic40 } from '../../cloudflare/packages/analysis/src/index.ts';
import { sourceScoresForGame } from '../src/analysis/provider-score.mjs';

const [leagueArg, seasonArg, gameIdArg, databaseArg] = process.argv.slice(2);
const league = String(leagueArg || '').toLowerCase();
const season = String(seasonArg || '');
const gameId = String(gameIdArg || '');
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dataRoot = path.join(projectRoot, 'basketball-data');
const LEAGUES = {
	nba: { database: 'NBA.sqlite', competitionId: 'nba', databaseSeason: (year) => year, sourceDirectory: 'nba', sourceSeason: (year) => year },
	wnba: { database: 'WNBA.sqlite', competitionId: 'wnba', databaseSeason: (year) => `WNBA${year}`, sourceDirectory: 'wnba', sourceSeason: (year) => year },
	euroleague: { database: 'EUROLEAGUE.sqlite', competitionId: 'euroleague', databaseSeason: (year) => year, sourceDirectory: 'europe', sourceSeason: (year) => year },
	eurocup: { database: 'EUROCUP.sqlite', competitionId: 'eurocup', databaseSeason: (year) => year, sourceDirectory: 'europe', sourceSeason: (year) => year },
	bnxt: { database: 'BNXT.sqlite', competitionId: 'bnxt', databaseSeason: (year) => year, sourceDirectory: 'europe', sourceSeason: (year) => year },
	korisliiga: { database: 'FINNISH_KORSILIIGA.sqlite', competitionId: 'korisliiga', databaseSeason: (year) => year, sourceDirectory: 'europe', sourceSeason: (year) => year },
	bleague: { database: 'BLEAGUE.sqlite', competitionId: 'bleague', databaseSeason: (year) => year, sourceDirectory: 'bleague', sourceSeason: (year) => year },
	cba: { database: 'CBA.sqlite', competitionId: 'cba', databaseSeason: (year) => year, sourceDirectory: 'cba', sourceSeason: (year) => year },
	nbl: { database: 'NBL.sqlite', competitionId: 'nbl', databaseSeason: (year) => year, sourceDirectory: 'nbl', sourceSeason: (year) => year },
};
const config = LEAGUES[league];
const valid = Boolean(config && /^\d{4}$/.test(season) && gameId);
if (!valid) {
	console.error('Usage: node scripts/audit_real_game_metrics.mjs <league> <season> <game-id> [database-path]');
	process.exitCode = 2;
} else {
	const defaultDatabase = path.join(dataRoot, 'data', 'SQL', config.database);
	const databasePath = path.resolve(databaseArg || defaultDatabase);
	const databaseSeason = config.databaseSeason(season);
	const sourcePath = path.join(dataRoot, 'data', 'raw', config.sourceDirectory, config.sourceSeason(season), `${gameId}.json`);
	const sourceBytes = await fs.readFile(sourcePath);
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const game = db.prepare('SELECT * FROM games WHERE id=? AND competition_id=? AND season_id=?').get(gameId, config.competitionId, databaseSeason);
		if (!game) throw new Error(`Game ${gameId} is absent from ${databasePath}`);
		const teams = db.prepare('SELECT * FROM team_game_stats WHERE game_id=? ORDER BY team_id').all(gameId);
		if (teams.length !== 2) throw new Error(`Expected two team rows, found ${teams.length}`);
		const players = db.prepare('SELECT * FROM player_game_stats WHERE game_id=? ORDER BY team_id,player_id').all(gameId);
		const teamMetrics = teams.map((team) => {
			const opponent = teams.find((row) => String(row.team_id) !== String(team.team_id));
			const input = {
				gameId, date: game.game_date || '', teamId: String(team.team_id), teamName: team.team_name || '',
				homeTeamId: String(game.home_team_id), awayTeamId: String(game.away_team_id), minutes: team.min,
				fgm: team.fgm, fga: team.fga, fg3m: team.fg3m, fg3a: team.fg3a, ftm: team.ftm, fta: team.fta,
				oreb: team.oreb, dreb: team.dreb, reb: team.reb, ast: team.ast, stl: team.stl, blk: team.blk,
				tov: team.tov, pts: team.pts, opponentFga: opponent.fga, opponentFg3a: opponent.fg3a,
				opponentFta: opponent.fta, opponentOreb: opponent.oreb, opponentDreb: opponent.dreb,
				opponentReb: opponent.reb, opponentTov: opponent.tov, opponentPts: opponent.pts,
			};
			const estimatedPossessions = team.fga - team.oreb + team.tov + 0.44 * team.fta;
			const opponentPossessions = opponent.fga - opponent.oreb + opponent.tov + 0.44 * opponent.fta;
			const manual = {
				effective_field_goal_percentage: (team.fgm + 0.5 * team.fg3m) / team.fga,
				true_shooting_percentage: team.pts / (2 * (team.fga + 0.44 * team.fta)),
				turnover_percentage: team.tov / (team.fga + 0.44 * team.fta + team.tov),
				offensive_rebounding_percentage: team.oreb / (team.oreb + opponent.dreb),
				free_throws_rate: team.fta / team.fga,
				pace_box_estimate_v1: (estimatedPossessions + opponentPossessions) / 2,
				offensive_rating: 100 * team.pts / estimatedPossessions,
				defensive_rating: 100 * opponent.pts / opponentPossessions,
				net_rating: 100 * team.pts / estimatedPossessions - 100 * opponent.pts / opponentPossessions,
			};
			const calculated = calculateMetrics(input);
			const comparisons = Object.fromEntries(Object.entries(manual).map(([metric, value]) => {
				const apiMetric = metric === 'pace_box_estimate_v1' ? 'pace' : metric;
				return [metric, { manual: value, sharedAnalysis: calculated[apiMetric] }];
			}));
			return { teamId: String(team.team_id), teamName: team.team_name, teamScore: team.pts,
				gameScore: String(team.team_id) === String(game.home_team_id) ? game.home_score : game.away_score,
				comparisons, rawInputs: { fgm: team.fgm, fga: team.fga, fg3m: team.fg3m, fta: team.fta, ftm: team.ftm,
				oreb: team.oreb, dreb: team.dreb, tov: team.tov, points: team.pts, opponentPoints: opponent.pts } };
		});
		const playerResults = players.map((player) => calculatePlayerFic40({
			minutes: player.min, pts: player.pts, reb: player.reb, ast: player.ast, stl: player.stl, blk: player.blk,
			fga: player.fga, fgm: player.fgm, fta: player.fta, ftm: player.ftm, tov: player.tov,
		}));
		const eligiblePlayerIndex = playerResults.findIndex((result) => result.status === 'available');
		const opponentResultsByTeam = new Map();
		for (const team of teams) {
			const opponentPlayers = players.filter((player) => String(player.team_id) !== String(team.team_id)).map((player) => calculatePlayerFic40({
				minutes: player.min, pts: player.pts, reb: player.reb, ast: player.ast, stl: player.stl, blk: player.blk,
				fga: player.fga, fgm: player.fgm, fta: player.fta, ftm: player.ftm, tov: player.tov,
			}));
			opponentResultsByTeam.set(String(team.team_id), opponentRosterMeanFic40(opponentPlayers));
		}
		const samplePlayer = players[eligiblePlayerIndex];
		const rawFile = JSON.parse(sourceBytes.toString('utf8'));
		const sourceTeamScores = sourceScoresForGame(rawFile, game);
		const gameScores = [game.home_score, game.away_score];
		const teamScoreMismatchCount = teams.filter((team) => {
			const teamGameScore = String(team.team_id) === String(game.home_team_id) ? game.home_score : game.away_score;
			return Number(team.pts) !== Number(teamGameScore);
		}).length;
		const sourceScoreMismatchCount = sourceTeamScores.some((score, index) => Number(score) !== Number(gameScores[index])) ? 1 : 0;
		const manualPlayerFic = samplePlayer ? (() => {
			const parsedMinutes = Number(String(samplePlayer.min).includes(':')
				? (() => { const [minutesPart, secondsPart] = String(samplePlayer.min).split(':').map(Number); return minutesPart + secondsPart / 60; })()
				: samplePlayer.min);
			const fic = samplePlayer.pts + samplePlayer.reb + samplePlayer.ast + samplePlayer.stl + samplePlayer.blk
				- (samplePlayer.fga - samplePlayer.fgm) - (samplePlayer.fta - samplePlayer.ftm) - samplePlayer.tov;
			return { fic, minutes: parsedMinutes, fic40: 40 * fic / parsedMinutes };
		})() : null;
		const metricErrors = teamMetrics.flatMap((team) => Object.entries(team.comparisons)
			.filter(([, comparison]) => comparison.sharedAnalysis === null || Math.abs(comparison.manual - comparison.sharedAnalysis) > 0.00011)
			.map(([name]) => `${team.teamName}.${name}`));
		if (samplePlayer && manualPlayerFic && (playerResults[eligiblePlayerIndex].fic === null
			|| Math.abs(playerResults[eligiblePlayerIndex].fic - manualPlayerFic.fic) > 0.00011
			|| playerResults[eligiblePlayerIndex].minutes === null
			|| Math.abs(playerResults[eligiblePlayerIndex].minutes - manualPlayerFic.minutes) > 0.00011
			|| playerResults[eligiblePlayerIndex].value === null
			|| Math.abs(playerResults[eligiblePlayerIndex].value - manualPlayerFic.fic40) > 0.00011)) {
			metricErrors.push(`${samplePlayer.player_name}.fic40`);
		}
		const report = {
			schemaVersion: 1,
			league, season, gameId, gameState: game.game_state,
			databaseEvidence: league === 'nba' && databasePath.startsWith(os.tmpdir()) ? 'isolated-scratch-rebuild' : 'canonical-read-only',
			databasePath: league === 'nba' && databasePath.startsWith(os.tmpdir()) ? path.basename(databasePath) : path.relative(projectRoot, databasePath),
			sourcePath: path.relative(projectRoot, sourcePath),
			sourceSha256: createHash('sha256').update(sourceBytes).digest('hex'),
			providerSourceScores: sourceTeamScores,
			gameScores,
			teamScoreMismatchCount,
			sourceScoreMismatchCount,
			playerRowCount: players.length,
			teamMetrics,
			playerFic40Sample: samplePlayer ? {
				playerId: String(samplePlayer.player_id), playerName: samplePlayer.player_name,
				input: { minutes: samplePlayer.min, pts: samplePlayer.pts, reb: samplePlayer.reb, ast: samplePlayer.ast,
					stl: samplePlayer.stl, blk: samplePlayer.blk, fga: samplePlayer.fga, fgm: samplePlayer.fgm,
					fta: samplePlayer.fta, ftm: samplePlayer.ftm, tov: samplePlayer.tov },
				manual: manualPlayerFic,
				result: playerResults[eligiblePlayerIndex],
			} : null,
			opponentFic40ByTeam: Object.fromEntries([...opponentResultsByTeam].map(([teamId, result]) => [teamId, result])),
			status: game.game_state === 'final' && teamScoreMismatchCount === 0 && sourceScoreMismatchCount === 0 && metricErrors.length === 0 ? 'passed' : 'failed',
			metricErrors,
			canonicalDatabaseModified: false,
		};
		if (game.game_state !== 'final' || !samplePlayer || teamScoreMismatchCount || sourceScoreMismatchCount || metricErrors.length) throw new Error(JSON.stringify(report, null, 2));
		const reportPath = path.join(projectRoot, 'docs', 'analysis-audits', `${league}-${season}-${gameId}-formula-check.json`);
		await fs.mkdir(path.dirname(reportPath), { recursive: true });
		await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
		console.log(JSON.stringify({ ...report, reportPath: path.relative(projectRoot, reportPath) }, null, 2));
	} finally { db.close(); }
}
