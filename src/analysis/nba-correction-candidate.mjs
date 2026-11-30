const PLAYER_KEYS = ['game_id', 'team_id', 'player_id'];
const TEAM_KEYS = ['game_id', 'team_id'];
const PLAYER_BOX_FIELDS = [
	'player_name', 'normalized_name', 'team_abbreviation', 'team_city', 'start_position', 'comment', 'min',
	'fgm', 'fga', 'fg_pct', 'fg3m', 'fg3a', 'fg3_pct', 'ftm', 'fta', 'ft_pct', 'oreb', 'dreb', 'reb',
	'ast', 'stl', 'blk', 'tov', 'pf', 'pts', 'plus_minus', 'ts_pct', 'efg_pct', 'game_score',
];
const TEAM_BOX_FIELDS = [
	'team_name', 'team_abbreviation', 'team_city', 'min', 'fgm', 'fga', 'fg_pct', 'fg3m', 'fg3a', 'fg3_pct',
	'ftm', 'fta', 'ft_pct', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'pts', 'plus_minus', 'ts_pct', 'efg_pct',
];

function keyOf(row, fields) {
	return fields.map((field) => String(row[field])).join('|');
}

function sameValue(left, right) {
	return left === right || (left == null && right == null);
}

function fieldChanges(current, rebuilt, fields) {
	const result = {};
	for (const field of fields) {
		if (!sameValue(current[field], rebuilt[field])) result[field] = rebuilt[field];
	}
	return result;
}

/** Build a narrow, data-only correction plan; this function never writes to a database. */
export function buildNbaCorrectionPlan({ current, rebuilt, sourceGameIds, staleStatGameIds, excludedGameIds }) {
	const sourceGames = new Set(sourceGameIds.map(String));
	const staleGames = new Set(staleStatGameIds.map(String));
	const excludedGames = new Set(excludedGameIds.map(String));
	const gameOps = [];
	const playerOps = [];
	const teamOps = [];
	const playerDeletes = [];
	const rebuiltGames = new Map(rebuilt.games.map((row) => [String(row.id), row]));
	const currentGames = new Map(current.games.map((row) => [String(row.id), row]));

	for (const gameId of sourceGames) {
		if (excludedGames.has(gameId)) continue;
		const before = currentGames.get(gameId);
		const after = rebuiltGames.get(gameId);
		if (!before || !after || after.game_state !== 'final') continue;
		const values = fieldChanges(before, after, ['game_state', 'home_score', 'away_score']);
		if (Object.keys(values).length) gameOps.push({ key: { id: gameId }, values });
	}

	const rebuiltPlayerRows = new Map(rebuilt.players.map((row) => [keyOf(row, PLAYER_KEYS), row]));
	for (const before of current.players) {
		const key = keyOf(before, PLAYER_KEYS);
		const after = rebuiltPlayerRows.get(key);
		if (!after) {
			if (sourceGames.has(String(before.game_id)) && !excludedGames.has(String(before.game_id))) {
				playerDeletes.push({ key: Object.fromEntries(PLAYER_KEYS.map((field) => [field, before[field]])) });
			}
			continue;
		}
		const gameId = String(before.game_id);
		if (!sourceGames.has(gameId) || excludedGames.has(gameId)) continue;
		const values = {};
		if (!sameValue(before.min, after.min) && Number(after.min) > 0) values.min = after.min;
		if (staleGames.has(gameId)) {
			const verifiedBoxFields = PLAYER_BOX_FIELDS.filter((field) => field !== 'min');
			Object.assign(values, fieldChanges(before, after, verifiedBoxFields));
		}
		if (after.ts_pct == null && after.fga != null && after.fta != null
			&& Number(after.fga) + 0.44 * Number(after.fta) === 0) values.ts_pct = null;
		if (after.efg_pct == null && after.fga != null && Number(after.fga) === 0) values.efg_pct = null;
		if (Object.keys(values).length) playerOps.push({ key: Object.fromEntries(PLAYER_KEYS.map((field) => [field, before[field]])), values });
	}

	const rebuiltTeamRows = new Map(rebuilt.teams.map((row) => [keyOf(row, TEAM_KEYS), row]));
	for (const before of current.teams) {
		const gameId = String(before.game_id);
		if (!staleGames.has(gameId) || excludedGames.has(gameId)) continue;
		const after = rebuiltTeamRows.get(keyOf(before, TEAM_KEYS));
		if (!after) continue;
		const values = fieldChanges(before, after, TEAM_BOX_FIELDS);
		if (Object.keys(values).length) teamOps.push({ key: Object.fromEntries(TEAM_KEYS.map((field) => [field, before[field]])), values });
	}

	return { games: gameOps, players: playerOps, teams: teamOps, playerDeletes };
}
