/**
 * @description Normalizes a team identifier (Rosetta team id, external id, code, or name)
 * into a lowercase lookup key. Empty/missing values collapse to `null`.
 * @param {unknown} value - Raw team identifier field.
 * @returns {string|null} Normalized key, or null when no identifier is present.
 */
function normalizeTeamKey(value) {
	const key = String(value ?? '').trim().toLowerCase();
	return key.length > 0 ? key : null;
}

/**
 * @description Collects every normalized identifier (id, external_id, team_code, name)
 * for a single Rosetta team record.
 * @param {Object|null|undefined} team - Rosetta schedule team object.
 * @returns {string[]} Non-empty normalized identifiers for the team.
 */
function teamIdentifiers(team) {
	if (!team || typeof team !== 'object') return [];
	const identifiers = [];
	for (const value of [team.id, team.external_id, team.team_code, team.name, team.external_team_name]) {
		const key = normalizeTeamKey(value);
		if (key) identifiers.push(key);
	}
	return [...new Set(identifiers)];
}

/**
 * @description Builds the set of identifiers belonging to teams that appear in
 * official NBL play (regular, postseason, and In-Season Tournament fixtures) for a
 * season. Preseason-only opponents absent from this set are, by definition,
 * non-NBL interleague opponents.
 * @param {Object[]} matches - Rosetta schedule match objects for one or more seasons.
 * @returns {Set<string>} Normalized identifiers for every NBL-affiliated team found.
 */
export function buildNblTeamIdSet(matches) {
	const nblTeamIds = new Set();
	for (const match of Array.isArray(matches) ? matches : []) {
		if (!match || typeof match !== 'object') continue;
		const matchType = String(match.match_type ?? match.matchType ?? '').trim().toLowerCase();
		const seasonType = String(match?.season?.season_type ?? match?.seasonType ?? '').trim().toLowerCase();
		// Preseason fixtures don't feature NBL clubs in official play, except the
		// In-Season Tournament (season_type 'in_season'), which is NBL-vs-NBL.
		if (matchType === 'preseason' && seasonType !== 'in_season') continue;
		for (const team of [match.home_team, match.away_team]) {
			for (const identifier of teamIdentifiers(team)) {
				nblTeamIds.add(identifier);
			}
		}
	}
	return nblTeamIds;
}

/**
 * @description Determines whether a Rosetta schedule match is a preseason interleague
 * exhibition, i.e. an NBL club facing a non-NBL opponent (overseas clubs, college
 * select teams, etc.). Such fixtures are irrelevant to NBL analysis and are skipped
 * by discovery/extraction.
 *
 * In-Season Tournament fixtures (`season.season_type === 'in_season'`) are official
 * NBL play and are always kept. Fails open (returns false) when the opponent set is
 * empty or either team is unidentifiable, so partial schedule data can never drop a
 * legitimate NBL fixture.
 * @param {Object|null|undefined} match - Rosetta schedule match object.
 * @param {Set<string>} nblTeamIds - Opponent set from {@link buildNblTeamIdSet}.
 * @returns {boolean} True when the match is a preseason interleague exhibition.
 */
export function isInterleaguePreseasonMatch(match, nblTeamIds) {
	if (!match || typeof match !== 'object') return false;
	const matchType = String(match.match_type ?? match.matchType ?? '').trim().toLowerCase();
	if (matchType !== 'preseason') return false;
	// In-Season Tournament fixtures are official NBL play; keep them unconditionally.
	const seasonType = String(match?.season?.season_type ?? match?.seasonType ?? '').trim().toLowerCase();
	if (seasonType === 'in_season') return false;
	if (!nblTeamIds || nblTeamIds.size === 0) return false;

	const homeIdentifiers = teamIdentifiers(match.home_team);
	const awayIdentifiers = teamIdentifiers(match.away_team);
	// Fail open when team metadata is missing: we cannot prove the fixture is interleague.
	if (homeIdentifiers.length === 0 || awayIdentifiers.length === 0) return false;

	const isNblTeam = (identifiers) => identifiers.some((identifier) => nblTeamIds.has(identifier));
	// Interleague means at least one participant is not an NBL-affiliated team.
	return !isNblTeam(homeIdentifiers) || !isNblTeam(awayIdentifiers);
}
