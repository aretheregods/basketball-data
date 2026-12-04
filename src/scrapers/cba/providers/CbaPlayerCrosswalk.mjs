import { cbaPlayerIdentityNameKey } from './CbaSupplementProvider.mjs';

/**
 * @description Builds same-game, same-team player crosswalk rows from a supplement roster.
 * A row is verified only when exactly one canonical box row and one provider row share the
 * normalized name within the team; duplicated or unmatched names stay explicit outcomes and
 * are never written as verified. Names that differ only by a middle dot match, names that
 * differ by a character do not.
 * @param {{gameId: string, seasonId: string, homeTeamId: string, awayTeamId: string, canonicalRows: Array<{playerId: string, playerName: string, teamId: string}>, supplement: {players: Array<{providerId: string, name: string, teamId: string}>, source: string, sourceCaptureSha256: string}, namespace?: string}} input - Crosswalk inputs
 * @returns {{rows: Array<Record<string, any>>, summary: {rows: number, verified: number, unmatched: number, ambiguous: number}}} Crosswalk rows and counts
 */
export function buildCbaPlayerCrosswalk(input) {
	const namespace = String(input.namespace || input.supplement?.source || 'supplement');
	const mappings = [];
	for (const [teamId, side] of [[input.homeTeamId, 'home'], [input.awayTeamId, 'away']]) {
		const canonical = (input.canonicalRows || []).filter(row => String(row.teamId) === String(teamId));
		const provider = (input.supplement?.players || []).filter(row => String(row.teamId) === String(teamId));
		const canonicalByName = new Map();
		for (const row of canonical) {
			const key = cbaPlayerIdentityNameKey(row.playerName);
			if (!key) continue;
			canonicalByName.set(key, [...(canonicalByName.get(key) || []), row]);
		}
		const providerByName = new Map();
		for (const row of provider) {
			const key = cbaPlayerIdentityNameKey(row.name);
			if (!key) continue;
			providerByName.set(key, [...(providerByName.get(key) || []), row]);
		}
		for (const key of new Set([...canonicalByName.keys(), ...providerByName.keys()])) {
			const canonicalRows = canonicalByName.get(key) || [];
			const providerRows = providerByName.get(key) || [];
			const status = canonicalRows.length === 1 && providerRows.length === 1
				? 'verified_exact_name'
				: canonicalRows.length > 1 || providerRows.length > 1 ? 'ambiguous' : 'unmatched';
			const count = Math.max(canonicalRows.length, providerRows.length, 1);
			for (let index = 0; index < count; index++) {
				const canonicalRow = canonicalRows[index];
				const providerRow = providerRows[index];
				mappings.push({
					league_id: 'cba',
					provider_namespace: namespace,
					provider_player_id: providerRow?.providerId ?? null,
					canonical_player_id: providerRow?.providerId ? `${namespace}:${providerRow.providerId}` : null,
					legacy_player_id: canonicalRow?.playerId ?? null,
					game_id: String(input.gameId),
					season_id: String(input.seasonId),
					team_id: String(teamId),
					mapping_method: 'same_game_team_normalized_name_exact',
					mapping_status: status,
					source_capture_sha256: input.supplement?.sourceCaptureSha256 ?? null,
					side,
				});
			}
		}
	}
	return {
		rows: mappings,
		summary: {
			rows: mappings.length,
			verified: mappings.filter(row => row.mapping_status === 'verified_exact_name').length,
			unmatched: mappings.filter(row => row.mapping_status === 'unmatched').length,
			ambiguous: mappings.filter(row => row.mapping_status === 'ambiguous').length,
		},
	};
}
