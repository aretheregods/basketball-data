/**
 * @file CbaParser.mjs
 * @description Parser converting official CBA `data-count` payloads (POST
 * `/api/player-match-datas/data-count`) into the unified box score shape shared by all leagues.
 *
 * Payload shape:
 * - `homeCounts` / `visitingCounts`: per-side row arrays.
 *   - Rows with a `playerId` are real player stat lines (`cnAlias` holds the Chinese player name,
 *     `upTime` holds played seconds).
 *   - The trailing `团队篮板/失误` summary row always carries `playerId: null` and must be filtered;
 *     future/forfeit fixtures contain ONLY that row, so the filtered result is empty and the game
 *     degrades to an unplayed skeleton.
 *
 * Team names, IDs, scores and the calendar date never appear in the payload itself, so the caller
 * supplies them through {@link CbaGameMeta} (harvest-time day feed first, `baseInfo` fallback).
 */
import { BaseNormalizer } from '../../../utils/BaseNormalizer.mjs';

/**
 * @description Official CBA game status codes reported by the day/schedule feeds.
 * @type {{ SCHEDULED: number, LIVE: number, FINAL: number }}
 */
export const CBA_STATUS = Object.freeze({
	SCHEDULED: 1,
	LIVE: 2,
	FINAL: 4
});

/**
 * @description Game metadata used to enrich a `data-count` payload with team identity, official
 * scores and the calendar date (the payload only carries per-player rows).
 * @typedef {Object} CbaGameMeta
 * @property {string} [scheduleId] - Official CBA schedule ID
 * @property {number|null} [status] - Game status (1 scheduled, 2 live, 4 final)
 * @property {string} [homeTeamId] - Official home team ID
 * @property {string} [awayTeamId] - Official visiting team ID
 * @property {string} [homeTeamName] - Chinese home team name
 * @property {string} [awayTeamName] - Chinese visiting team name
 * @property {number|null} [homeScore] - Official home score (null before the game is final)
 * @property {number|null} [awayScore] - Official visiting score (null before the game is final)
 * @property {string} [gameDate] - Scheduled calendar date (`YYYY-MM-DD`)
 * @property {number} [matchTypeId] - Official schedule match type
 * @property {string} [competitionId] - Competition catalog key
 * @property {string} [eventName] - Special event name, when applicable
 * @property {boolean} [isSpecialEvent] - Whether this is an in-season special event
 */

/**
 * @description Parses an official count while retaining unavailable values as null.
 * @param {any} value - Raw value from the payload
 * @returns {number|null} Finite provider count or null when absent/invalid
 */
function toNullableNumber(value) {
	return BaseNormalizer.toNullableNumber(value);
}

/**
 * @description Converts the CBA `upTime` field (played seconds) into the `MM:SS` string expected
 * by the unified box score schema.
 * @param {any} upTime - Played seconds as reported by the official API
 * @returns {string|null} `MM:SS` clock string or null when unavailable
 */
export function formatUpTime(upTime) {
	const seconds = toNullableNumber(upTime);
	if (seconds === null) return null;
	if (seconds <= 0) {
		return '00:00';
	}
	const total = Math.floor(seconds);
	const minutes = Math.floor(total / 60);
	const remainder = total % 60;
	return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

/**
 * @description Builds the unplayed/no-boxscore skeleton that downstream stages recognise as
 * "not played yet" via `BaseNormalizer.isGameUnplayed` (empty player rosters). Known team
 * names/scores from `meta` are retained for logging purposes.
 * @param {string} gameId - Unified game identifier (e.g. `CBA2024_100110420`)
 * @param {string} season - Season start year
 * @param {CbaGameMeta|null} [meta] - Optional game metadata used to retain known team names/scores
 * @returns {Object} Unified box score skeleton with empty player arrays
 */
export function createUnplayedSkeleton(gameId, season, meta = null) {
	const known = meta && typeof meta === 'object' ? meta : null;
	return {
		gameId,
		season,
		gameDate: (known && known.gameDate) || '',
		competitionId: known?.competitionId || 'cba',
		matchTypeId: known?.matchTypeId ?? null,
		eventName: known?.eventName || null,
		isSpecialEvent: Boolean(known?.isSpecialEvent),
		homeTeam: {
			teamId: (known && String(known.homeTeamId ?? '')) || '',
			teamName: (known && known.homeTeamName) || 'Unplayed',
			score: known ? toNullableNumber(known.homeScore) : null,
			players: []
		},
		awayTeam: {
			teamId: (known && String(known.awayTeamId ?? '')) || '',
			teamName: (known && known.awayTeamName) || 'Unplayed',
			score: known ? toNullableNumber(known.awayScore) : null,
			players: []
		}
	};
}

/**
 * @description Maps one side's raw `data-count` rows into unified player statistics.
 * The trailing team summary row (`playerId: null`, `cnAlias: '团队篮板/失误'`) is filtered out.
 * @param {any[]} rows - Raw `homeCounts` / `visitingCounts` rows
 * @returns {Object[]} Unified player entries (empty when the side has no player rows)
 */
function parsePlayerRows(rows) {
	if (!Array.isArray(rows) || rows.length === 0) {
		return [];
	}

	return rows
		.filter(row => row && typeof row === 'object' && row.playerId !== null && row.playerId !== undefined && String(row.playerId).trim() !== '')
		.map(row => ({
			playerId: String(row.playerId).trim(),
			playerName: String(row.cnAlias ?? '').trim(),
			// Per-game starter flag. The play-by-play roster payload reuses the field name
			// `gameStart` for a season-level roster flag (6-15 players per side), so only this
			// box-score copy is a valid lineup source.
			isStarter: Number(row.gameStart) === 1,
			statistics: {
				min: formatUpTime(row.upTime),
				// `min` is a rounded 1-decimal minute string (lossy by up to 3 s). Period-start
				// reconstruction compares the exact provider seconds, so keep them too.
				up_time: toNullableNumber(row.upTime),
				pts: toNullableNumber(row.points),
				fgm: toNullableNumber(row.fieldGoals),
				fga: toNullableNumber(row.fieldGoalsAttempted),
				fg3m: toNullableNumber(row.threePointGoals),
				fg3a: toNullableNumber(row.threePointAttempted),
				ftm: toNullableNumber(row.freeThrows),
				fta: toNullableNumber(row.freeThrowsAttempted),
				oreb: toNullableNumber(row.reboundsOffensive),
				dreb: toNullableNumber(row.reboundsDefensive),
				reb: toNullableNumber(row.rebounds),
				ast: toNullableNumber(row.assists),
				stl: toNullableNumber(row.steals),
				blk: toNullableNumber(row.blocked),
				tov: toNullableNumber(row.turnovers),
				pf: toNullableNumber(row.fouls),
				plus_minus: toNullableNumber(row.plusMinus)
			}
		}));
}

/** @param {any[]} rows @returns {Record<string, number|null>} */
function parseTeamStatistics(rows) {
	const players = parsePlayerRows(rows);
	const summary = Array.isArray(rows) ? rows.find(row => row && row.playerId == null) : null;
	const sumPlayers = (field) => BaseNormalizer.sumNullableNumbers(players.map(player => player.statistics[field]));
	const teamValue = (field, providerField) => {
		const playerTotal = sumPlayers(field);
		const teamResidual = toNullableNumber(summary?.[providerField]);
		if (playerTotal === null) return null;
		return teamResidual === null ? playerTotal : playerTotal + teamResidual;
	};
	return {
		fgm: sumPlayers('fgm'), fga: sumPlayers('fga'), fg3m: sumPlayers('fg3m'), fg3a: sumPlayers('fg3a'),
		ftm: sumPlayers('ftm'), fta: sumPlayers('fta'),
		oreb: teamValue('oreb', 'reboundsOffensive'),
		dreb: teamValue('dreb', 'reboundsDefensive'),
		reb: teamValue('reb', 'rebounds'),
		ast: sumPlayers('ast'), stl: sumPlayers('stl'), blk: sumPlayers('blk'),
		tov: teamValue('tov', 'turnovers'), pf: sumPlayers('pf'),
	};
}

/**
 * @description Parses an official CBA `data-count` payload plus its game metadata into the unified
 * box score shape. Returns an unplayed skeleton when the game has not reached a final state or
 * carries no player rows (future fixtures, live games, and forfeits).
 * @param {Object} payload - Raw `data-count` payload (`homeCounts`, `visitingCounts`)
 * @param {string} gameId - Unified game identifier (e.g. `CBA2024_100110420`)
 * @param {string} season - Season start year
 * @param {CbaGameMeta|null} [meta] - Game metadata (team names/IDs/scores/date/status)
 * @returns {Object} Unified box score object
 * @throws {Error} If the payload is not an object
 */
export function parseCbaGame(payload, gameId, season, meta = null) {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
		throw new Error(`[CbaParser] Payload for ${gameId} is not an object.`);
	}

	const known = meta && typeof meta === 'object' ? meta : null;

	// Known-but-not-final status: never expose live or scheduled statistics.
	if (known && known.status !== null && known.status !== undefined && Number(known.status) !== CBA_STATUS.FINAL) {
		return createUnplayedSkeleton(gameId, season, known);
	}

	const homePlayers = parsePlayerRows(payload.homeCounts);
	const awayPlayers = parsePlayerRows(payload.visitingCounts);
	const metadataHasHome = Boolean(known && (known.homeTeamId || known.homeTeamName));
	const metadataHasAway = Boolean(known && (known.awayTeamId || known.awayTeamName));
	const metadataHasScores = Boolean(known && known.homeScore !== null && known.homeScore !== undefined &&
		known.awayScore !== null && known.awayScore !== undefined);
	const homePlayerScore = BaseNormalizer.sumNullableNumbers(homePlayers.map(player => player.statistics.pts));
	const awayPlayerScore = BaseNormalizer.sumNullableNumbers(awayPlayers.map(player => player.statistics.pts));
	const homeTeamName = known?.homeTeamName || '';
	const awayTeamName = known?.awayTeamName || '';
	const homeScore = metadataHasScores ? toNullableNumber(known.homeScore) : homePlayerScore;
	const awayScore = metadataHasScores ? toNullableNumber(known.awayScore) : awayPlayerScore;

	// Future/forfeit fixtures only contain the filtered summary row: keep known team
	// identity but expose empty rosters so downstream stages treat it as unplayed.
	if (homePlayers.length === 0 && awayPlayers.length === 0) {
		return createUnplayedSkeleton(gameId, season, known);
	}

	return {
		gameId,
		season,
		gameDate: (known && known.gameDate) || '',
		competitionId: known?.competitionId || 'cba',
		matchTypeId: known?.matchTypeId ?? null,
		eventName: known?.eventName || null,
		isSpecialEvent: Boolean(known?.isSpecialEvent),
		homeTeam: {
			teamId: metadataHasHome ? String(known.homeTeamId ?? '') : '',
			teamName: homeTeamName,
			score: homeScore,
			statistics: {
				...parseTeamStatistics(payload.homeCounts), pts: homeScore,
				plus_minus: homeScore === null || awayScore === null ? null : homeScore - awayScore,
			},
			players: homePlayers
		},
		awayTeam: {
			teamId: metadataHasAway ? String(known.awayTeamId ?? '') : '',
			teamName: awayTeamName,
			score: awayScore,
			statistics: {
				...parseTeamStatistics(payload.visitingCounts), pts: awayScore,
				plus_minus: homeScore === null || awayScore === null ? null : awayScore - homeScore,
			},
			players: awayPlayers
		}
	};
}
