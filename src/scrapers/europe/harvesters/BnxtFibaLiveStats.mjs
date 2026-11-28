/**
 * @file BnxtFibaLiveStats.mjs
 * @description Fetches and maps public BNXT Genius Sports LiveStats game feeds.
 */

import { BaseNormalizer } from '#utils';

const FIBA_DATA_URL = 'https://fibalivestats.dcd.shared.geniussports.com/data';

/**
 * @description Fetches a match's public Genius Sports LiveStats JSON feed.
 * @param {string|number} matchId - Genius LiveStats match identifier.
 * @param {typeof fetch} [fetchImpl=fetch] - Fetch implementation, injectable for tests.
 * @returns {Promise<Object|null>} The validated match payload, or null if unavailable.
 * @throws {Error} Throws when the request fails or the response is not valid LiveStats data.
 */
export async function fetchBnxtFibaLiveStats(matchId, fetchImpl = fetch) {
	if (!matchId) return null;
	const url = `${FIBA_DATA_URL}/${encodeURIComponent(String(matchId))}/data.json`;
	const response = await fetchImpl(url, {
		headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
	});
	if (!response.ok) {
		throw new Error(`FIBA LiveStats request failed for match ${matchId}: HTTP ${response.status}`);
	}
	const data = await response.json();
	if (!data || typeof data !== 'object' || !(data.tm || data.pbp)) {
		throw new Error(`FIBA LiveStats returned an invalid payload for match ${matchId}`);
	}
	return data;
}

/**
 * @description Converts a Genius LiveStats team/player block to BNXT's unified box-score shape.
 * @param {Object} rawTeam - Genius LiveStats team payload.
 * @param {string} teamKey - Team number from the LiveStats payload.
 * @param {string|number} matchId - Genius match identifier.
 * @returns {Object} Unified team box score.
 */
function mapFibaTeam(rawTeam, teamKey, matchId) {
	const players = Object.entries(rawTeam.pl || {}).map(([playerNo, player]) => {
		const fullName = [player.internationalFirstName || player.firstName, player.internationalFamilyName || player.familyName]
			.filter(Boolean).join(' ').trim() || player.name || `Player ${playerNo}`;
		const oreb = BaseNormalizer.toNullableNumber(player.sReboundsOffensive);
		const dreb = BaseNormalizer.toNullableNumber(player.sReboundsDefensive);
		const totalRebounds = BaseNormalizer.toNullableNumber(player.sReboundsTotal);
		return {
			playerId: `fiba-${matchId}-${teamKey}-${playerNo}`,
			playerName: fullName,
			jerseyNumber: player.shirtNumber || null,
			statistics: {
				min: player.sMinutes || '0:00',
				pts: BaseNormalizer.toNullableNumber(player.sPoints),
				fgm: BaseNormalizer.toNullableNumber(player.sFieldGoalsMade),
				fga: BaseNormalizer.toNullableNumber(player.sFieldGoalsAttempted),
				fg3m: BaseNormalizer.toNullableNumber(player.sThreePointersMade),
				fg3a: BaseNormalizer.toNullableNumber(player.sThreePointersAttempted),
				ftm: BaseNormalizer.toNullableNumber(player.sFreeThrowsMade),
				fta: BaseNormalizer.toNullableNumber(player.sFreeThrowsAttempted),
				oreb: BaseNormalizer.toNullableNumber(player.sReboundsOffensive),
				dreb: BaseNormalizer.toNullableNumber(player.sReboundsDefensive),
				reb: totalRebounds ?? (oreb === null || dreb === null ? null : oreb + dreb),
				ast: BaseNormalizer.toNullableNumber(player.sAssists),
				stl: BaseNormalizer.toNullableNumber(player.sSteals),
				blk: BaseNormalizer.toNullableNumber(player.sBlocks),
				tov: BaseNormalizer.toNullableNumber(player.sTurnovers),
				pf: BaseNormalizer.toNullableNumber(player.sFoulsPersonal),
				plus_minus: BaseNormalizer.toNullableNumber(player.sPlusMinusPoints)
			},
			advancedStats: {
				pointsSecondChance: Number(player.sPointsSecondChance || 0),
				pointsFastBreak: Number(player.sPointsFastBreak || 0),
				pointsInThePaint: Number(player.sPointsInThePaint || 0),
				efficiency: player.eff_1 ?? null
			}
		};
	});
	const totals = {
		pts: BaseNormalizer.toNullableNumber(rawTeam.tot_sPoints ?? rawTeam.score),
		fgm: BaseNormalizer.toNullableNumber(rawTeam.tot_sFieldGoalsMade),
		fga: BaseNormalizer.toNullableNumber(rawTeam.tot_sFieldGoalsAttempted),
		fg3m: BaseNormalizer.toNullableNumber(rawTeam.tot_sThreePointersMade),
		fg3a: BaseNormalizer.toNullableNumber(rawTeam.tot_sThreePointersAttempted),
		ftm: BaseNormalizer.toNullableNumber(rawTeam.tot_sFreeThrowsMade),
		fta: BaseNormalizer.toNullableNumber(rawTeam.tot_sFreeThrowsAttempted),
		oreb: BaseNormalizer.toNullableNumber(rawTeam.tot_sReboundsOffensive),
		dreb: BaseNormalizer.toNullableNumber(rawTeam.tot_sReboundsDefensive),
		reb: BaseNormalizer.toNullableNumber(rawTeam.tot_sReboundsTotal),
		ast: BaseNormalizer.toNullableNumber(rawTeam.tot_sAssists),
		stl: BaseNormalizer.toNullableNumber(rawTeam.tot_sSteals),
		blk: BaseNormalizer.toNullableNumber(rawTeam.tot_sBlocks),
		tov: BaseNormalizer.toNullableNumber(rawTeam.tot_sTurnovers),
		pf: BaseNormalizer.toNullableNumber(rawTeam.tot_sFoulsPersonal)
	};
	const score = BaseNormalizer.toNullableNumber(rawTeam.full_score ?? rawTeam.score) ?? totals.pts;
	return {
		teamId: rawTeam.code || `T${teamKey}`,
		teamName: rawTeam.nameInternational || rawTeam.name || `Team ${teamKey}`,
		score,
		statistics: totals,
		advancedStats: {
			pointsFromTurnovers: Number(rawTeam.tot_sPointsFromTurnovers || 0),
			pointsSecondChance: Number(rawTeam.tot_sPointsSecondChance || 0),
			pointsFastBreak: Number(rawTeam.tot_sPointsFastBreak || 0),
			benchPoints: Number(rawTeam.tot_sBenchPoints || 0),
			pointsInThePaint: Number(rawTeam.tot_sPointsInThePaint || 0),
			biggestLead: Number(rawTeam.tot_sBiggestLead || 0),
			biggestScoringRun: Number(rawTeam.tot_sBiggestScoringRun || 0),
			leadChanges: Number(rawTeam.tot_sLeadChanges || 0)
		},
		players
	};
}

/**
 * @description Maps a Genius LiveStats game payload to the BNXT unified box-score shape.
 * LiveStats team keys 1 and 2 are the home and away sides respectively.
 * @param {Object} data - Genius LiveStats payload.
 * @param {Object} options - Game metadata.
 * @param {string} options.gameId - Repository game identifier.
 * @param {string} options.competitionId - Repository competition identifier.
 * @param {string} options.seasonYear - BNXT season end year.
 * @param {string|number} options.matchId - Genius match identifier.
 * @param {string} [options.gameDate] - Date from schedule metadata if available.
 * @returns {Object|null} Unified box score or null if team/player stats are absent.
 */
export function mapBnxtFibaBoxScore(data, { gameId, competitionId, seasonYear, matchId, gameDate = '' }) {
	const teams = data?.tm;
	if (!teams?.['1'] || !teams?.['2']) return null;
	const homeTeam = mapFibaTeam(teams['1'], '1', matchId);
	const awayTeam = mapFibaTeam(teams['2'], '2', matchId);
	return {
		gameId,
		competitionId,
		seasonId: seasonYear,
		gameDate,
		source: 'fiba_livestats',
		geniusMatchId: String(matchId),
		homeTeam,
		awayTeam,
		advancedStats: {
			period: Number(data.period || 0),
			periodLength: Number(data.periodLength || 10),
			periodsMax: Number(data.periodsMax || 4)
		}
	};
}
