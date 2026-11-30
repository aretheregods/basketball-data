/** Read source scores in archived home/away order without guessing provider row order. */
export function sourceScoresForGame(raw, game) {
	if (raw?.homeTeam?.score != null && raw?.awayTeam?.score != null) {
		return [Number(raw.homeTeam.score), Number(raw.awayTeam.score)];
	}
	const teamStats = raw?.resultSets?.find((resultSet) => resultSet.name === 'TeamStats');
	if (teamStats) {
		const teamIdIndex = teamStats.headers.indexOf('TEAM_ID');
		const pointsIndex = teamStats.headers.indexOf('PTS');
		if (teamIdIndex < 0 || pointsIndex < 0) throw new Error('Provider TeamStats result set has no TEAM_ID/PTS fields');
		const pointsByTeam = new Map(teamStats.rowSet.map((row) => [String(row[teamIdIndex]), Number(row[pointsIndex])]));
		const home = pointsByTeam.get(String(game.home_team_id));
		const away = pointsByTeam.get(String(game.away_team_id));
		if (home == null || away == null) throw new Error('Provider TeamStats cannot map both teams to the archived home/away IDs');
		return [home, away];
	}
	throw new Error('Unsupported provider box-score shape for source score verification');
}
