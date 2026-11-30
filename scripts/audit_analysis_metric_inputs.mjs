#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const DATABASES = Object.freeze({
	NBA: 'NBA.sqlite', WNBA: 'WNBA.sqlite', EUROLEAGUE: 'EUROLEAGUE.sqlite', EUROCUP: 'EUROCUP.sqlite',
	BNXT: 'BNXT.sqlite', KORISLIIGA: 'FINNISH_KORSILIIGA.sqlite', BLEAGUE: 'BLEAGUE.sqlite', CBA: 'CBA.sqlite', NBL: 'NBL.sqlite',
});
const PLAYER_FIELDS = ['pts', 'reb', 'ast', 'stl', 'blk', 'fga', 'fgm', 'fg3m', 'fg3a', 'fta', 'ftm', 'tov', 'oreb', 'dreb', 'pf', 'plus_minus'];
const TEAM_FIELDS = ['pts', 'fga', 'fgm', 'fg3m', 'fg3a', 'fta', 'ftm', 'tov', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'pf', 'plus_minus'];
const FIC_FIELDS = ['pts', 'reb', 'ast', 'stl', 'blk', 'fga', 'fgm', 'fta', 'ftm', 'tov'];

function number(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function minutes(value) {
	if (typeof value !== 'string' && typeof value !== 'number') return null;
	const raw = String(value).trim();
	if (!raw) return null;
	if (!raw.includes(':')) { const parsed = number(raw); return parsed !== null && parsed > 0 ? parsed : null; }
	const parts = raw.split(':').map(Number);
	if (parts.length !== 2 || !parts.every(Number.isFinite) || parts[0] < 0 || parts[1] < 0 || parts[1] >= 60) return null;
	const parsed = parts[0] + parts[1] / 60;
	return parsed > 0 ? parsed : null;
}

function minuteValueStatus(value) {
	if (value === null || value === undefined || String(value).trim() === '') return 'missing';
	const raw = String(value).trim();
	if (!raw.includes(':')) {
		const parsed = number(raw);
		if (parsed === null || parsed < 0) return 'invalid';
		return parsed === 0 ? 'zero' : 'valid';
	}
	const parts = raw.split(':').map(Number);
	if (parts.length !== 2 || !parts.every(Number.isFinite) || parts[0] < 0 || parts[1] < 0 || parts[1] >= 60) return 'invalid';
	return parts[0] === 0 && parts[1] === 0 ? 'zero' : 'valid';
}

function isNonPlayerSummaryRow(row) {
	const playerId = String(row.player_id ?? '').trim().toLowerCase();
	const playerName = String(row.player_name ?? '').trim().toLowerCase();
	return playerId.endsWith('_team') || playerName === 'team/bench' || playerName === 'team';
}

function fieldsPresent(rows, fields) {
	return Object.fromEntries(fields.map((field) => {
		const observed = rows.filter((row) => field === 'min' ? minutes(row[field]) !== null : number(row[field]) !== null).length;
		const zero = field === 'min' ? 0 : rows.filter((row) => number(row[field]) === 0).length;
		return [field, { observed, missing: rows.length - observed, zero }];
	}));
}

function rateCoverage(rows, predicate) {
	const available = rows.filter(predicate).length;
	return { available, unavailable: rows.length - available };
}

function blockerCounts(rows, blockers) {
	return Object.fromEntries(Object.entries(blockers).map(([name, predicate]) => [name, rows.filter(predicate).length]));
}

function eligibilityBreakdown(rows, eligible, blockers) {
	const primaryReasons = { eligible: rows.filter(eligible).length };
	const reasonFlags = {};
	for (const [reason, predicate] of Object.entries(blockers)) {
		reasonFlags[reason] = rows.filter(predicate).length;
		primaryReasons[reason] = rows.filter((row) => !eligible(row) && predicate(row)
			&& !Object.entries(blockers).some(([earlierReason, earlierPredicate]) =>
				Object.hasOwn(primaryReasons, earlierReason) && earlierPredicate(row))).length;
	}
	return { rows: rows.length, eligible: primaryReasons.eligible, ineligible: rows.length - primaryReasons.eligible, primaryReasons, reasonFlags };
}

function zeroMinuteFicRows(rows) {
	const zeroRows = rows.filter((row) => !isNonPlayerSummaryRow(row) && minuteValueStatus(row.min) === 'zero');
	const allPresent = (row) => FIC_FIELDS.every((field) => number(row[field]) !== null);
	return {
		zeroMinuteRowsWithAllCountingStatsZero: zeroRows.filter((row) => allPresent(row) && FIC_FIELDS.every((field) => number(row[field]) === 0)).length,
		zeroMinuteRowsWithAnyNonzeroCountingStat: zeroRows.filter((row) => allPresent(row) && FIC_FIELDS.some((field) => number(row[field]) !== 0)).length,
		zeroMinuteRowsWithMissingCountingStats: zeroRows.filter((row) => !allPresent(row)).length,
	};
}

function scoringCoherence(rows) {
	const comparable = rows.filter((row) => ['pts', 'fgm', 'fg3m', 'ftm'].every((field) => number(row[field]) !== null));
	const coherent = comparable.filter((row) => number(row.pts) === 2 * number(row.fgm) + number(row.fg3m) + number(row.ftm)).length;
	return { comparable: comparable.length, coherent, inconsistent: comparable.length - coherent };
}

function opponentRowsByGame(teamRows) {
	const rowsByGame = new Map();
	for (const row of teamRows) rowsByGame.set(String(row.game_id), [...(rowsByGame.get(String(row.game_id)) || []), row]);
	const opponentByGameTeam = new Map();
	for (const [gameId, rows] of rowsByGame) {
		if (rows.length !== 2 || !rows[0].team_id || !rows[1].team_id || String(rows[0].team_id) === String(rows[1].team_id)) continue;
		opponentByGameTeam.set(`${gameId}:${rows[0].team_id}`, rows[1]);
		opponentByGameTeam.set(`${gameId}:${rows[1].team_id}`, rows[0]);
	}
	return { opponentByGameTeam, rowsByGame };
}

function summarizeSeason(playerRows, teamRows, gameRows) {
	const games = new Map(gameRows.map((row) => [String(row.id), row]));
	const analysisPlayerRows = playerRows.filter((row) => !isNonPlayerSummaryRow(row));
	const teams = new Map(teamRows.map((row) => [`${row.game_id}:${row.team_id}`, row]));
	const { opponentByGameTeam, rowsByGame } = opponentRowsByGame(teamRows);
	const teamPoss = (row) => {
		const fga = number(row?.fga), oreb = number(row?.oreb), tov = number(row?.tov), fta = number(row?.fta);
		return fga === null || oreb === null || tov === null || fta === null ? null : fga - oreb + tov + 0.44 * fta;
	};
	const playerMetric = (predicate) => rateCoverage(analysisPlayerRows, predicate);
	const teamMetric = (predicate) => rateCoverage(teamRows, predicate);
	const playersWithTeam = analysisPlayerRows.map((row) => ({ row, team: teams.get(`${row.game_id}:${row.team_id}`), game: games.get(String(row.game_id)) }));
	const teamWithOpponent = teamRows.map((row) => ({ row, opponent: opponentByGameTeam.get(`${row.game_id}:${row.team_id}`) || null }));
	const playerContext = (row) => ({ row, team: teams.get(`${row.game_id}:${row.team_id}`), opponent: opponentByGameTeam.get(`${row.game_id}:${row.team_id}`) || null });
	return {
		playerRows: playerRows.length,
		analysisPlayerRows: analysisPlayerRows.length,
		nonPlayerSummaryRows: playerRows.length - analysisPlayerRows.length,
		playerScoringCoherence: scoringCoherence(analysisPlayerRows),
		playerFic40Inputs: playerMetric((row) => minutes(row.min) !== null && FIC_FIELDS.every((field) => number(row[field]) !== null)),
		playerFic40Blockers: blockerCounts(analysisPlayerRows, {
			missingMinutes: (row) => minuteValueStatus(row.min) === 'missing',
			zeroMinutes: (row) => minuteValueStatus(row.min) === 'zero',
			invalidMinutes: (row) => minuteValueStatus(row.min) === 'invalid',
			missingFicComponents: (row) => FIC_FIELDS.some((field) => number(row[field]) === null),
		}),
		playerFic40Eligibility: {
			...eligibilityBreakdown(playerRows,
				(row) => !isNonPlayerSummaryRow(row) && minutes(row.min) !== null && FIC_FIELDS.every((field) => number(row[field]) !== null),
				{
					nonPlayerSummaryRow: (row) => isNonPlayerSummaryRow(row),
					missingMinutes: (row) => minuteValueStatus(row.min) === 'missing',
					invalidMinutes: (row) => minuteValueStatus(row.min) === 'invalid',
					zeroMinutes: (row) => minuteValueStatus(row.min) === 'zero',
					missingFicComponents: (row) => FIC_FIELDS.some((field) => number(row[field]) === null),
				}),
			...zeroMinuteFicRows(playerRows),
		},
		playerTsInputs: playerMetric((row) => number(row.pts) !== null && number(row.fga) !== null && number(row.fta) !== null && number(row.fga) + 0.44 * number(row.fta) > 0),
		playerTsBlockers: blockerCounts(analysisPlayerRows, {
			missingPoints: (row) => number(row.pts) === null,
			missingFga: (row) => number(row.fga) === null,
			missingFta: (row) => number(row.fta) === null,
			zeroAttemptsDenominator: (row) => number(row.fga) !== null && number(row.fta) !== null && number(row.fga) + 0.44 * number(row.fta) === 0,
			negativeAttemptsDenominator: (row) => number(row.fga) !== null && number(row.fta) !== null && number(row.fga) + 0.44 * number(row.fta) < 0,
		}),
		playerUsageInputs: playerMetric((row) => {
			const team = teams.get(`${row.game_id}:${row.team_id}`);
			return minutes(row.min) !== null && minutes(team?.min) !== null
				&& ['fga', 'fta', 'tov'].every((field) => number(row[field]) !== null && number(team[field]) !== null)
				&& number(team.fga) + 0.44 * number(team.fta) + number(team.tov) > 0;
		}),
		playerAdvancedRateInputs: {
			efgPct: playerMetric((row) => number(row.fgm) !== null && number(row.fg3m) !== null && number(row.fga) > 0),
			ftPerFga: playerMetric((row) => number(row.fta) !== null && number(row.fga) > 0),
			astPerTurnover: playerMetric((row) => number(row.ast) !== null && number(row.tov) > 0),
			stealsPerTurnover: playerMetric((row) => number(row.stl) !== null && number(row.tov) > 0),
			hob: playerMetric((row) => {
				const team = teams.get(`${row.game_id}:${row.team_id}`);
				return number(row.fgm) !== null && number(row.ast) !== null && number(team?.fgm) > 0;
			}),
			orbPct: playerMetric((row) => {
				const { team, opponent } = playerContext(row);
				return number(row.oreb) !== null && minutes(row.min) !== null && minutes(team?.min) !== null
					&& number(team?.oreb) !== null && number(opponent?.dreb) !== null && number(team.oreb) + number(opponent.dreb) > 0;
			}),
			drbPct: playerMetric((row) => {
				const { team, opponent } = playerContext(row);
				return number(row.dreb) !== null && minutes(row.min) !== null && minutes(team?.min) !== null
					&& number(team?.dreb) !== null && number(opponent?.oreb) !== null && number(team.dreb) + number(opponent.oreb) > 0;
			}),
			trbPct: playerMetric((row) => {
				const { team, opponent } = playerContext(row);
				return number(row.reb) !== null && minutes(row.min) !== null && minutes(team?.min) !== null
					&& number(team?.reb) !== null && number(opponent?.reb) !== null && number(team.reb) + number(opponent.reb) > 0;
			}),
			astPct: playerMetric((row) => {
				const { team } = playerContext(row);
				const playerMinutes = minutes(row.min), teamMinutes = minutes(team?.min);
				if (number(row.ast) === null || number(row.fgm) === null || playerMinutes === null || teamMinutes === null || number(team?.fgm) === null) return false;
				return (playerMinutes / (teamMinutes / 5)) * number(team.fgm) - number(row.fgm) > 0;
			}),
			stlPct: playerMetric((row) => {
				const { opponent } = playerContext(row);
				return number(row.stl) !== null && minutes(row.min) !== null && teamPoss(opponent) !== null && teamPoss(opponent) > 0;
			}),
			blkPct: playerMetric((row) => {
				const { opponent } = playerContext(row);
				return number(row.blk) !== null && minutes(row.min) !== null
					&& number(opponent?.fga) !== null && number(opponent?.fg3a) !== null && number(opponent.fga) > number(opponent.fg3a);
			}),
			tovPct: playerMetric((row) => number(row.tov) !== null && number(row.fga) !== null && number(row.fta) !== null
				&& number(row.fga) + 0.44 * number(row.fta) + number(row.tov) > 0),
			doubleTripleDoubleInputs: playerMetric((row) => ['pts', 'reb', 'ast', 'blk', 'stl'].every((field) => number(row[field]) !== null)),
		},
		teamRows: teamRows.length,
		boxOpponentPairedGames: [...rowsByGame.values()].filter((rows) => rows.length === 2 && new Set(rows.map((row) => String(row.team_id))).size === 2).length,
		gameCatalogLinkedTeamRows: teamRows.filter((row) => games.has(String(row.game_id))).length,
		teamPossessionsInputs: teamMetric((row) => { const value = teamPoss(row); return value !== null && value > 0; }),
		teamRatingInputs: rateCoverage(teamWithOpponent, ({ row, opponent }) => {
			const own = teamPoss(row), faced = teamPoss(opponent);
			return number(row.pts) !== null && number(opponent?.pts) !== null && own !== null && own > 0 && faced !== null && faced > 0;
		}),
		teamRatingBlockers: blockerCounts(teamWithOpponent, {
			missingOpponentPair: (entry) => entry.opponent === null,
			missingPoints: ({ row, opponent }) => number(row.pts) === null || number(opponent?.pts) === null,
			missingPossessionInput: ({ row, opponent }) => teamPoss(row) === null || teamPoss(opponent) === null,
			invalidPossessions: ({ row, opponent }) => (teamPoss(row) !== null && teamPoss(row) <= 0) || (teamPoss(opponent) !== null && teamPoss(opponent) <= 0),
		}),
		teamRatingEligibility: eligibilityBreakdown(teamWithOpponent,
			({ row, opponent }) => {
				const own = teamPoss(row), faced = teamPoss(opponent);
				return number(row.pts) !== null && number(opponent?.pts) !== null && own !== null && own > 0 && faced !== null && faced > 0;
			},
			{
				missingOpponentPair: ({ opponent }) => opponent === null,
				missingPoints: ({ row, opponent }) => number(row.pts) === null || number(opponent?.pts) === null,
				missingPossessionComponents: ({ row, opponent }) => teamPoss(row) === null || teamPoss(opponent) === null,
				nonPositivePossessions: ({ row, opponent }) => (teamPoss(row) !== null && teamPoss(row) <= 0) || (teamPoss(opponent) !== null && teamPoss(opponent) <= 0),
			}),
		teamOrbPctInputs: teamMetric((row) => {
			const opponent = opponentByGameTeam.get(`${row.game_id}:${row.team_id}`);
			return number(row.oreb) !== null && number(opponent?.dreb) !== null && number(row.oreb) + number(opponent.dreb) > 0;
		}),
		playerHobInputs: rateCoverage(playersWithTeam, ({ row, team }) => number(row.fgm) !== null && number(row.ast) !== null && number(team?.fgm) > 0),
	};
}

export function auditDatabase(db, league, database = '<memory>') {
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name)));
	const teams = tables.has('team_game_stats') ? db.prepare('SELECT * FROM team_game_stats').all() : [];
	const players = tables.has('player_game_stats') ? db.prepare('SELECT * FROM player_game_stats').all() : [];
	const playerColumns = tables.has('player_game_stats')
		? new Set(db.prepare('PRAGMA table_info(player_game_stats)').all().map((column) => String(column.name))) : new Set();
	const analysisPlayers = players.filter((row) => !isNonPlayerSummaryRow(row));
	const gameColumns = tables.has('games')
		? new Set(db.prepare('PRAGMA table_info(games)').all().map((column) => String(column.name))) : new Set();
	const gameSelect = ['id', 'home_team_id', 'away_team_id', 'season_id']
		.map((column) => gameColumns.has(column) ? column : `NULL AS ${column}`)
		.concat(['game_state', 'home_score', 'away_score'].map((column) => gameColumns.has(column) ? column : `'unknown' AS ${column}`))
		.join(',');
	const gameRows = tables.has('games') ? db.prepare(`SELECT ${gameSelect} FROM games`).all() : [];
	const gameMap = new Map(gameRows.map((row) => [String(row.id), row]));
	const teamsByGameTeam = new Map(teams.map((row) => [`${row.game_id}:${row.team_id}`, row]));
	const { opponentByGameTeam, rowsByGame } = opponentRowsByGame(teams);
	const teamWithOpponent = teams.map((row) => ({ row, opponent: opponentByGameTeam.get(`${row.game_id}:${row.team_id}`) || null }));
	const teamPoss = (row) => {
		const fga = number(row?.fga), oreb = number(row?.oreb), tov = number(row?.tov), fta = number(row?.fta);
		return fga === null || oreb === null || tov === null || fta === null ? null : fga - oreb + tov + 0.44 * fta;
	};
	const teamCoverage = {
		rows: teams.length,
		boxOpponentPairedGames: [...rowsByGame.values()].filter((rows) => rows.length === 2 && new Set(rows.map((row) => String(row.team_id))).size === 2).length,
		gameCatalogLinkedRows: teams.filter((row) => gameMap.has(String(row.game_id))).length,
		fields: fieldsPresent(teams, TEAM_FIELDS),
		boxPossessionsEstimate: rateCoverage(teams, (row) => { const value = teamPoss(row); return value !== null && value > 0; }),
		fourFactors: {
			efg: rateCoverage(teams, (row) => number(row.fgm) !== null && number(row.fg3m) !== null && number(row.fga) > 0),
			tovPct: rateCoverage(teams, (row) => number(row.tov) !== null && number(row.fga) !== null && number(row.fta) !== null && (number(row.fga) + 0.44 * number(row.fta) + number(row.tov)) > 0),
			orbPct: rateCoverage(teamWithOpponent, ({ row, opponent }) => number(row.oreb) !== null && number(opponent?.dreb) !== null && number(row.oreb) + number(opponent.dreb) > 0),
			ftRate: rateCoverage(teams, (row) => number(row.fta) !== null && number(row.fga) > 0),
		},
		teamRatings: rateCoverage(teamWithOpponent, ({ row, opponent }) => {
			const ownPoss = teamPoss(row), oppPoss = teamPoss(opponent);
			return number(row.pts) !== null && number(opponent?.pts) !== null && ownPoss !== null && ownPoss > 0 && oppPoss !== null && oppPoss > 0;
		}),
		teamRatingEligibility: eligibilityBreakdown(teamWithOpponent,
			({ row, opponent }) => {
				const own = teamPoss(row), faced = teamPoss(opponent);
				return number(row.pts) !== null && number(opponent?.pts) !== null && own !== null && own > 0 && faced !== null && faced > 0;
			},
			{
				missingOpponentPair: ({ opponent }) => opponent === null,
				missingPoints: ({ row, opponent }) => number(row.pts) === null || number(opponent?.pts) === null,
				missingPossessionComponents: ({ row, opponent }) => teamPoss(row) === null || teamPoss(opponent) === null,
				nonPositivePossessions: ({ row, opponent }) => (teamPoss(row) !== null && teamPoss(row) <= 0) || (teamPoss(opponent) !== null && teamPoss(opponent) <= 0),
			}),
	};
	const playerCoverage = {
		rows: players.length,
		analysisPlayerRows: analysisPlayers.length,
		nonPlayerSummaryRows: players.length - analysisPlayers.length,
		scoringCoherence: scoringCoherence(analysisPlayers),
		fields: fieldsPresent(analysisPlayers, [...PLAYER_FIELDS, 'min']),
		candidateMetrics: {
			fic40: rateCoverage(analysisPlayers, (row) => minutes(row.min) !== null && FIC_FIELDS.every((field) => number(row[field]) !== null)),
			tsPct: rateCoverage(analysisPlayers, (row) => number(row.pts) !== null && number(row.fga) !== null && number(row.fta) !== null && number(row.fga) + 0.44 * number(row.fta) > 0),
			efgPct: rateCoverage(analysisPlayers, (row) => number(row.fgm) !== null && number(row.fg3m) !== null && number(row.fga) > 0),
			ftPerFga: rateCoverage(analysisPlayers, (row) => number(row.fta) !== null && number(row.fga) > 0),
			astPerTurnover: rateCoverage(analysisPlayers, (row) => number(row.ast) !== null && number(row.tov) !== null && number(row.tov) > 0),
			stealsPerTurnover: rateCoverage(analysisPlayers, (row) => number(row.stl) !== null && number(row.tov) !== null && number(row.tov) > 0),
			hob: rateCoverage(analysisPlayers, (row) => {
				const team = teamsByGameTeam.get(`${row.game_id}:${row.team_id}`);
				return number(row.fgm) !== null && number(row.ast) !== null && number(team?.fgm) > 0;
			}),
			usageEstimate: rateCoverage(analysisPlayers, (row) => {
				const team = teamsByGameTeam.get(`${row.game_id}:${row.team_id}`);
				return minutes(row.min) !== null && minutes(team?.min) !== null
					&& ['fga', 'fta', 'tov'].every((field) => number(row[field]) !== null && number(team[field]) !== null)
					&& (number(team.fga) + 0.44 * number(team.fta) + number(team.tov)) > 0;
			}),
			orbPctInputs: rateCoverage(analysisPlayers, (row) => {
				const team = teamsByGameTeam.get(`${row.game_id}:${row.team_id}`);
				const opponent = opponentByGameTeam.get(`${row.game_id}:${row.team_id}`);
				return number(row.oreb) !== null && minutes(row.min) !== null && minutes(team?.min) !== null
					&& number(team?.oreb) !== null && number(opponent?.dreb) !== null
					&& number(team.oreb) + number(opponent.dreb) > 0;
			}),
			drbPctInputs: rateCoverage(analysisPlayers, (row) => {
				const team = teamsByGameTeam.get(`${row.game_id}:${row.team_id}`);
				const opponent = opponentByGameTeam.get(`${row.game_id}:${row.team_id}`);
				return number(row.dreb) !== null && minutes(row.min) !== null && minutes(team?.min) !== null
					&& number(team?.dreb) !== null && number(opponent?.oreb) !== null
					&& number(team.dreb) + number(opponent.oreb) > 0;
			}),
			trbPctInputs: rateCoverage(analysisPlayers, (row) => {
				const team = teamsByGameTeam.get(`${row.game_id}:${row.team_id}`);
				const opponent = opponentByGameTeam.get(`${row.game_id}:${row.team_id}`);
				return number(row.reb) !== null && minutes(row.min) !== null && minutes(team?.min) !== null
					&& number(team?.reb) !== null && number(opponent?.reb) !== null
					&& number(team.reb) + number(opponent.reb) > 0;
			}),
			astPctInputs: rateCoverage(analysisPlayers, (row) => {
				const team = teamsByGameTeam.get(`${row.game_id}:${row.team_id}`);
				return number(row.ast) !== null && number(row.fgm) !== null && minutes(row.min) !== null
					&& minutes(team?.min) !== null && number(team?.fgm) !== null;
			}),
			stlPctInputs: rateCoverage(analysisPlayers, (row) => {
				const opponent = opponentByGameTeam.get(`${row.game_id}:${row.team_id}`);
				return number(row.stl) !== null && minutes(row.min) !== null && teamPoss(opponent) !== null;
			}),
			blkPctInputs: rateCoverage(analysisPlayers, (row) => {
				const opponent = opponentByGameTeam.get(`${row.game_id}:${row.team_id}`);
				return number(row.blk) !== null && minutes(row.min) !== null
					&& number(opponent?.fga) !== null && number(opponent?.fg3a) !== null && number(opponent.fga) > number(opponent.fg3a);
			}),
			turnoverPct: rateCoverage(analysisPlayers, (row) => number(row.tov) !== null && number(row.fga) !== null && number(row.fta) !== null
				&& number(row.fga) + 0.44 * number(row.fta) + number(row.tov) > 0),
			doubleTripleDoubleInputs: rateCoverage(analysisPlayers, (row) => ['pts', 'reb', 'ast', 'blk', 'stl'].every((field) => number(row[field]) !== null)),
		},
		fic40Eligibility: {
			...eligibilityBreakdown(players,
				(row) => !isNonPlayerSummaryRow(row) && minutes(row.min) !== null && FIC_FIELDS.every((field) => number(row[field]) !== null),
				{
					nonPlayerSummaryRow: (row) => isNonPlayerSummaryRow(row),
					missingMinutes: (row) => minuteValueStatus(row.min) === 'missing',
					invalidMinutes: (row) => minuteValueStatus(row.min) === 'invalid',
					zeroMinutes: (row) => minuteValueStatus(row.min) === 'zero',
					missingFicComponents: (row) => FIC_FIELDS.some((field) => number(row[field]) === null),
				}),
			...zeroMinuteFicRows(players),
		},
		technicalFoulColumnPresent: playerColumns.has('tech'),
	};
	const seasons = [...new Set([...players.map((row) => String(row.season ?? '<unknown>')),
		...teams.map((row) => String(row.season ?? '<unknown>'))])].sort();
	const seasonCoverage = seasons.map((season) => summarizeSeason(
		players.filter((row) => String(row.season ?? '<unknown>') === season),
		teams.filter((row) => String(row.season ?? '<unknown>') === season), gameRows,
	));
	seasonCoverage.forEach((row, index) => { row.season = seasons[index]; });
	const gameStates = {};
	for (const row of gameRows) {
		const state = String(row.game_state ?? 'unknown');
		gameStates[state] = (gameStates[state] || 0) + 1;
	}
	const hasResultScore = (row) => number(row.home_score) !== null && number(row.away_score) !== null
		&& (number(row.home_score) > 0 || number(row.away_score) > 0);
	return { league, database, games: gameRows.length,
		gameCatalogStatus: {
			stateCounts: gameStates,
			nonFinalRowsWithResultScores: gameRows.filter((row) => String(row.game_state) !== 'final' && hasResultScore(row)).length,
			finalRowsMissingScore: gameRows.filter((row) => String(row.game_state) === 'final' && !hasResultScore(row)).length,
		},
		player: playerCoverage, team: teamCoverage,
		seasons: seasonCoverage };
}

export function auditDirectory(sourceDirectory) {
	return Object.entries(DATABASES).map(([league, file]) => {
		const databasePath = path.resolve(sourceDirectory, file);
		if (!fs.existsSync(databasePath)) throw new Error(`Missing ${league} database ${databasePath}`);
		const db = new DatabaseSync(databasePath, { readOnly: true });
		try { return auditDatabase(db, league, file); }
		finally { db.close(); }
	});
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const sourceDirectory = path.resolve(process.argv[2] || 'data/SQL');
	console.log(JSON.stringify({ auditVersion: 'analysis-metric-inputs-v1', generatedAt: new Date().toISOString(), sourceDirectory, leagues: auditDirectory(sourceDirectory) }, null, 2));
}
