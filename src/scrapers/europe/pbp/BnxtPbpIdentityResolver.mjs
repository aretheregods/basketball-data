/** Normalize a display name or provider alias for conservative identity comparison. */
function normalize(value) {
	return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const GENERATIONAL_SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);

/** Splits a name into its first name and surname components, dropping a generational suffix. */
function nameSegments(name) {
	const parts = String(name ?? '').trim().split(/[\s-]+/).filter(Boolean);
	const withoutSuffix = parts.length > 1 && GENERATIONAL_SUFFIXES.has(normalize(parts.at(-1)))
		? parts.slice(0, -1)
		: parts;
	return { first: withoutSuffix[0] || '', surname: withoutSuffix.slice(1) };
}

function buildRosterIndex(roster) {
	const exact = new Map();
	const initialSurname = new Map();
	const surnameIndex = new Map();
	for (const player of roster || []) {
		const id = String(player.player_id ?? player.id ?? '');
		const name = String(player.player_name ?? player.name ?? '').trim();
		if (!id || !name) continue;
		for (const key of [normalize(id), normalize(name)]) {
			if (key) exact.set(key, [...(exact.get(key) || []), id]);
		}
		// A provider may shorten a compound surname to one of its components
		// (`J. Thomas` for `Jamarii D'Aje Johnson-Thomas`), so the whole
		// surname and every surname component are indexed. A key shared by two
		// players stays ambiguous and is refused rather than guessed.
		const { first, surname } = nameSegments(name);
		const initial = normalize(first)[0] || '';
		const keys = new Set();
		if (surname.length > 0) {
			keys.add(`${initial}${surname.map(normalize).join('')}`);
			for (const segment of surname) keys.add(`${initial}${normalize(segment)}`);
		}
		for (const key of keys) {
			if (key) initialSurname.set(key, [...(initialSurname.get(key) || []), id]);
		}
		// A provider can abbreviate a middle name to its initial (`L. Darthard`
		// for `Calvashawn Letre Darthard`), so the first-name initial can
		// disagree. The full surname and each surname component are indexed
		// separately; a key shared by two players stays ambiguous.
		if (surname.length > 0) {
			const surnameKeys = new Set([surname.map(normalize).join('')]);
			for (const segment of surname) surnameKeys.add(normalize(segment));
			for (const key of surnameKeys) {
				if (key) surnameIndex.set(key, [...(surnameIndex.get(key) || []), id]);
			}
		}
	}
	return { exact, initialSurname, surname: surnameIndex };
}

/**
 * Builds a per-team alias resolver for one game's box roster.
 *
 * The play-by-play must run its lineup state machine on canonical player ids:
 * the provider spells the same player two ways inside one game (`J. Thomas` and
 * `J. Johnson-Thomas`), and tracking aliases would seat one player twice and
 * leave the real fifth unseated.
 *
 * @param {Record<string, any>[]} roster - Same-game player box rows.
 * @param {{homeTeamId: string|number, awayTeamId: string|number}} teams - Canonical sides.
 * @returns {(teamId: string|number, alias: string) => string|null} Resolver.
 */
export function createBnxtAliasResolver(roster, teams) {
	const indexes = new Map();
	for (const teamId of [String(teams.homeTeamId), String(teams.awayTeamId)]) {
		indexes.set(teamId, buildRosterIndex((roster || []).filter((player) => String(player.team_id ?? player.teamId) === teamId)));
	}
	return (teamId, alias) => {
		const index = indexes.get(String(teamId));
		if (!index) return null;
		return resolveAlias(alias, index).id;
	};
}

function resolveAlias(alias, index) {
	const normalized = normalize(alias);
	const exactCandidates = [...new Set(index.exact.get(normalized) || [])];
	if (exactCandidates.length === 1) return { id: exactCandidates[0], status: 'exact' };
	if (exactCandidates.length > 1) return { id: null, status: 'ambiguous' };
	const { first, surname } = nameSegments(alias);
	if (surname.length === 0) return { id: null, status: 'unmatched' };
	const initial = normalize(first)[0] || '';
	const keys = [`${initial}${surname.map(normalize).join('')}`];
	for (const segment of surname) keys.push(`${initial}${normalize(segment)}`);
	// A discriminating surname component is preferred over a common one: the
	// alias `B. van der Vuurst` matches on `Vuurst` even when `van` is shared by
	// several players. A component that is still shared is ambiguous, and only a
	// full name plus component set with no unique candidate is ambiguous.
	let sawAmbiguous = false;
	for (const key of keys) {
		const candidates = [...new Set(index.initialSurname.get(key) || [])];
		if (candidates.length === 1) return { id: candidates[0], status: 'initial_surname' };
		if (candidates.length > 1) sawAmbiguous = true;
	}
	// The first-name initial can belong to a middle name the box roster keeps
	// in full, so a unique surname (whole or component) is the next strongest
	// match. Ambiguity is still refused rather than guessed.
	const surnameKeys = new Set([surname.map(normalize).join('')]);
	for (const segment of surname) surnameKeys.add(normalize(segment));
	for (const key of surnameKeys) {
		if (!key) continue;
		const candidates = [...new Set(index.surname.get(key) || [])];
		if (candidates.length === 1) return { id: candidates[0], status: 'surname' };
		if (candidates.length > 1) sawAmbiguous = true;
	}
	return { id: null, status: sawAmbiguous ? 'ambiguous' : 'unmatched' };
}

/**
 * Resolve abbreviated BNXT PBP player aliases against the same game's, same team's box roster.
 * Unresolved event identities become null; a stint lineup with any unresolved actor is quarantined.
 * @param {string} gameId - Canonical game identifier.
 * @param {Record<string, any>[]} events - Transformed PBP events.
 * @param {Record<string, any>[]} stints - Transformed lineup stints.
 * @param {Record<string, any>[]} roster - Same-game player box rows.
 * @param {{homeTeamId: string|number, awayTeamId: string|number}} teams - Canonical sides.
 * @returns {{events: Record<string, any>[], stints: Record<string, any>[], summary: Record<string, number>}}
 */
export function resolveBnxtPbpIdentities(gameId, events, stints, roster, teams) {
	const teamIndexes = new Map();
	for (const teamId of [String(teams.homeTeamId), String(teams.awayTeamId)]) {
		teamIndexes.set(teamId, buildRosterIndex(roster.filter((player) => String(player.team_id ?? player.teamId) === teamId)));
	}
	const summary = { exact: 0, initialSurname: 0, surname: 0, ambiguous: 0, unmatched: 0, quarantinedLineupSides: 0 };
	const resolveForTeam = (teamId, alias) => {
		const result = teamIndexes.get(String(teamId)) ? resolveAlias(alias, teamIndexes.get(String(teamId))) : { id: null, status: 'unmatched' };
		if (result.status === 'exact') summary.exact++;
		else if (result.status === 'initial_surname') summary.initialSurname++;
		else if (result.status === 'surname') summary.surname++;
		else if (result.status === 'ambiguous') summary.ambiguous++;
		else summary.unmatched++;
		return result.id;
	};
	const resolvedEvents = events.map((event) => ({
		...event,
		player_id: event.player_id ? resolveForTeam(event.team_id, event.player_id) : null,
		secondary_player_id: event.secondary_player_id ? resolveForTeam(event.team_id, event.secondary_player_id) : null,
	}));
	const resolveLineup = (serialized, teamId) => {
		let lineup;
		try { lineup = JSON.parse(serialized || '[]'); } catch { lineup = null; }
		if (!Array.isArray(lineup)) { summary.quarantinedLineupSides++; return '[]'; }
		const mapped = lineup.map((alias) => resolveForTeam(teamId, alias));
		if (mapped.some((id) => id === null) || new Set(mapped).size !== mapped.length) {
			summary.quarantinedLineupSides++;
			return '[]';
		}
		return JSON.stringify(mapped.sort());
	};
	const resolvedStints = stints.map((stint) => ({
		...stint,
		home_lineup_hash: resolveLineup(stint.home_lineup_hash, teams.homeTeamId),
		away_lineup_hash: resolveLineup(stint.away_lineup_hash, teams.awayTeamId),
	}));
	return { events: resolvedEvents, stints: resolvedStints, summary };
}
