/**
 * @description Normalizes the provider-native advanced game box score that the NBA and WNBA
 * stats hosts publish at `/stats/boxscoreadvancedv3`. The v3 payload uses camelCase keys
 * (`possessions`, `offensiveRating`, ...), while older result sets use `POSS`, `OFF_RATING`.
 * Both spellings are read here so no capture is silently discarded for cosmetic schema drift.
 */

/** Provider endpoint that produced a rating capture. */
export const PROVIDER_NATIVE_SOURCE = '/stats/boxscoreadvancedv3';

/** Unit published by the provider for every rating field. */
export const PROVIDER_NATIVE_UNITS = 'points per 100 possessions';

/**
 * @description Reads the first present candidate field and keeps its declared name, so a
 * downstream report can show which spelling the provider actually used.
 * @param {Record<string, unknown>} statistics - One team's statistics object.
 * @param {string[]} candidates - Candidate field names, legacy spelling first.
 * @returns {{field: string, value: unknown, number: number | null} | null} Field reading.
 */
function readCandidate(statistics, candidates) {
	for (const name of candidates) {
		if (!(name in statistics)) continue;
		const value = statistics[name];
		const number = Number(value);
		return { field: name, value, number: Number.isFinite(number) ? number : null };
	}
	return null;
}

/**
 * @description Extracts both team rows of provider-native possessions and ratings from an
 * advanced box-score payload.
 * @param {unknown} payload - Parsed JSON body from the provider endpoint.
 * @returns {{gameId: string | null, teams: Array<{
 *   teamId: string,
 *   teamTricode: string | null,
 *   possessions: {field: string, value: unknown, number: number | null} | null,
 *   pace: {field: string, value: unknown, number: number | null} | null,
 *   offensiveRating: {field: string, value: unknown, number: number | null} | null,
 *   defensiveRating: {field: string, value: unknown, number: number | null} | null,
 *   netRating: {field: string, value: unknown, number: number | null} | null
 * }>} | null} Normalized capture, or null when the payload is not an advanced box score.
 */
export function normalizeAdvancedBoxScore(payload) {
	const advanced = /** @type {any} */ (payload)?.boxScoreAdvanced;
	if (!advanced?.homeTeam?.statistics || !advanced?.awayTeam?.statistics) return null;
	const teams = [];
	for (const side of [advanced.homeTeam, advanced.awayTeam]) {
		const statistics = side.statistics;
		teams.push({
			teamId: String(side.teamId ?? ''),
			teamTricode: side.teamTricode ?? null,
			possessions: readCandidate(statistics, ['possessions', 'POSS']),
			pace: readCandidate(statistics, ['pace', 'PACE']),
			offensiveRating: readCandidate(statistics, ['offensiveRating', 'OFF_RATING']),
			defensiveRating: readCandidate(statistics, ['defensiveRating', 'DEF_RATING']),
			netRating: readCandidate(statistics, ['netRating', 'NET_RATING']),
		});
	}
	if (teams.length !== 2 || teams.some((team) => team.teamId === '')) return null;
	return {
		gameId: advanced.gameId ? String(advanced.gameId) : null,
		teams,
	};
}

/**
 * @description Packs one team's provider-native ratings into the JSON text that
 * `team_game_stats.provider_metrics` stores. Units, source and capture time travel with the
 * numbers so a reader never has to infer them from the league.
 * @param {ReturnType<typeof normalizeAdvancedBoxScore>} capture - Normalized capture.
 * @param {{teamId: string}} team - Team row to serialize.
 * @param {string} capturedAt - UTC ISO timestamp of the request.
 * @returns {string | null} JSON text, or null when the team row is absent.
 */
export function toProviderMetricsRecord(capture, team, capturedAt) {
	if (!capture) return null;
	const row = capture.teams.find((candidate) => candidate.teamId === team.teamId);
	if (!row) return null;
	return JSON.stringify({
		source: PROVIDER_NATIVE_SOURCE,
		units: PROVIDER_NATIVE_UNITS,
		captured_at: capturedAt,
		game_id: capture.gameId,
		team_id: row.teamId,
		possessions: row.possessions?.number ?? null,
		pace: row.pace?.number ?? null,
		off_rating: row.offensiveRating?.number ?? null,
		def_rating: row.defensiveRating?.number ?? null,
		net_rating: row.netRating?.number ?? null,
	});
}

/**
 * @description Measures whether a captured rating reproduces its own possession denominator and
 * whether the published net rating equals offense minus defense. These are internal-consistency
 * checks on the provider series, not comparisons against a box estimate.
 * @param {ReturnType<typeof normalizeAdvancedBoxScore>} capture - Normalized capture.
 * @param {(teamId: string) => number | null} pointsForTeam - Stored final points for a team.
 * @returns {{teams: Array<Record<string, number | string | null>>,
 *   sharedPossession: boolean, maxOffensiveRatingResidual: number | null,
 *   netRatingIdentities: number, teamRows: number}} Residual summary.
 */
export function summarizeProviderRatings(capture, pointsForTeam) {
	if (!capture) return { teams: [], sharedPossession: false, maxOffensiveRatingResidual: null, netRatingIdentities: 0, teamRows: 0 };
	const teams = capture.teams.map((team) => {
		const possessions = team.possessions?.number ?? null;
		const off = team.offensiveRating?.number ?? null;
		const def = team.defensiveRating?.number ?? null;
		const net = team.netRating?.number ?? null;
		const points = pointsForTeam(team.teamId);
		const recomputed = possessions !== null && possessions > 0 && points !== null
			? Number(((100 * points) / possessions).toFixed(3))
			: null;
		return {
			teamId: team.teamId,
			teamTricode: team.teamTricode,
			possessions,
			pace: team.pace?.number ?? null,
			offensiveRating: off,
			defensiveRating: def,
			netRating: net,
			storedPoints: points,
			recomputedOffensiveRating: recomputed,
			offensiveRatingResidual: recomputed !== null && off !== null
				? Number((recomputed - off).toFixed(3))
				: null,
			netRatingResidual: off !== null && def !== null && net !== null
				? Number((off - def - net).toFixed(3))
				: null,
		};
	});
	const [first, second] = teams;
	const sharedPossession = first?.possessions !== null && first?.possessions !== undefined
		&& second?.possessions !== null && second?.possessions !== undefined
		&& first.possessions === second.possessions;
	const residuals = teams
		.map((team) => team.offensiveRatingResidual)
		.filter((value) => value !== null);
	const identities = teams.filter((team) => team.netRatingResidual !== null && Math.abs(team.netRatingResidual) <= 0.1);
	return {
		teams,
		sharedPossession,
		maxOffensiveRatingResidual: residuals.length ? Math.max(.../** @type {number[]} */ (residuals)) : null,
		netRatingIdentities: identities.length,
		teamRows: teams.length,
	};
}
