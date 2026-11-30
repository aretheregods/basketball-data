/** Normalize names only for deterministic, same-game identity comparison. */
export function playerIdentityNameKey(value) {
	return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Match provider roster rows to canonical box rows within a game and team.
 * Ambiguous and unmatched records are retained as explicit outcomes.
 * @param {{leagueId:string,providerNamespace:string,gameId:string,seasonId:string,teamId:string,canonicalRows:Array<{playerId:string,playerName:string}>,providerRows:Array<{providerPlayerId:string,playerName:string,captureSha256:string}>}} input
 */
export function buildGamePlayerCrosswalk(input) {
	const canonicalByName = new Map();
	for (const row of input.canonicalRows) {
		const key = playerIdentityNameKey(row.playerName);
		canonicalByName.set(key, [...(canonicalByName.get(key) || []), row]);
	}
	const providerByName = new Map();
	for (const row of input.providerRows) {
		const key = playerIdentityNameKey(row.playerName);
		providerByName.set(key, [...(providerByName.get(key) || []), row]);
	}
	const keys = new Set([...canonicalByName.keys(), ...providerByName.keys()]);
	const mappings = [];
	for (const key of keys) {
		const canonical = canonicalByName.get(key) || [];
		const provider = providerByName.get(key) || [];
		const status = canonical.length === 1 && provider.length === 1 ? 'verified_exact_name'
			: canonical.length > 1 || provider.length > 1 ? 'ambiguous' : 'unmatched';
		const count = Math.max(canonical.length, provider.length, 1);
		for (let index = 0; index < count; index += 1) {
			const canonicalRow = canonical[index];
			const providerRow = provider[index];
			mappings.push({
				league_id: input.leagueId,
				provider_namespace: input.providerNamespace,
				provider_player_id: providerRow?.providerPlayerId ?? null,
				canonical_player_id: providerRow?.providerPlayerId ? `${input.providerNamespace}:${providerRow.providerPlayerId}` : null,
				legacy_player_id: canonicalRow?.playerId ?? null,
				game_id: input.gameId,
				season_id: input.seasonId,
				team_id: input.teamId,
				mapping_method: 'same_game_team_normalized_name_exact',
				mapping_status: status,
				source_capture_sha256: providerRow?.captureSha256 ?? null,
			});
		}
	}
	return mappings;
}

/** Summarize mappings and identity conflicts without collapsing any aliases. */
export function summarizePlayerCrosswalk(mappings) {
	const verified = mappings.filter((row) => row.mapping_status === 'verified_exact_name');
	const legacyToProvider = new Map();
	const providerToLegacy = new Map();
	for (const row of verified) {
		legacyToProvider.set(row.legacy_player_id, new Set([...(legacyToProvider.get(row.legacy_player_id) || []), row.provider_player_id]));
		providerToLegacy.set(row.provider_player_id, new Set([...(providerToLegacy.get(row.provider_player_id) || []), row.legacy_player_id]));
	}
	return {
		rows: mappings.length,
		verified: verified.length,
		unmatched: mappings.filter((row) => row.mapping_status === 'unmatched').length,
		ambiguous: mappings.filter((row) => row.mapping_status === 'ambiguous').length,
		legacyIdsWithMultipleProviderIds: [...legacyToProvider].filter(([, ids]) => ids.size > 1).length,
		providerIdsWithMultipleLegacyIds: [...providerToLegacy].filter(([, ids]) => ids.size > 1).length,
	};
}
