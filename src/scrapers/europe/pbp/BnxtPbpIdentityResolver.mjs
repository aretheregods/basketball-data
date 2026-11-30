/** Normalize a display name or provider alias for conservative identity comparison. */
function normalize(value) {
	return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function buildRosterIndex(roster) {
	const exact = new Map();
	const initialSurname = new Map();
	for (const player of roster || []) {
		const id = String(player.player_id ?? player.id ?? '');
		const name = String(player.player_name ?? player.name ?? '').trim();
		if (!id || !name) continue;
		for (const key of [normalize(id), normalize(name)]) {
			if (key) exact.set(key, [...(exact.get(key) || []), id]);
		}
		const parts = name.split(/\s+/);
		const alias = `${normalize(parts[0])[0] || ''}${normalize(parts.at(-1))}`;
		if (alias) initialSurname.set(alias, [...(initialSurname.get(alias) || []), id]);
	}
	return { exact, initialSurname };
}

function resolveAlias(alias, index) {
	const normalized = normalize(alias);
	const exactCandidates = [...new Set(index.exact.get(normalized) || [])];
	if (exactCandidates.length === 1) return { id: exactCandidates[0], status: 'exact' };
	if (exactCandidates.length > 1) return { id: null, status: 'ambiguous' };
	const parts = String(alias ?? '').trim().split(/\s+/);
	if (parts.length < 2) return { id: null, status: 'unmatched' };
	const initials = normalize(parts.slice(0, -1).join(''));
	const firstInitial = initials[0] || '';
	const key = `${firstInitial}${normalize(parts.at(-1))}`;
	const candidates = [...new Set(index.initialSurname.get(key) || [])];
	if (candidates.length === 1) return { id: candidates[0], status: 'initial_surname' };
	return { id: null, status: candidates.length > 1 ? 'ambiguous' : 'unmatched' };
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
	const summary = { exact: 0, initialSurname: 0, ambiguous: 0, unmatched: 0, quarantinedLineupSides: 0 };
	const resolveForTeam = (teamId, alias) => {
		const result = teamIndexes.get(String(teamId)) ? resolveAlias(alias, teamIndexes.get(String(teamId))) : { id: null, status: 'unmatched' };
		if (result.status === 'exact') summary.exact++;
		else if (result.status === 'initial_surname') summary.initialSurname++;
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
