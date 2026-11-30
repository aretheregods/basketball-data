/**
 * @description Maps a Sportpress game record to the shared Europe schedule shape.
 * @param {Object} game - Provider-native Sportpress game record.
 * @param {string} season - BNXT season end year.
 * @returns {Object} Normalized fixture retaining the provider status.
 */
export function mapBnxtSportpressGame(game, season) {
	const competitors = Array.isArray(game?.competitors) ? game.competitors : [];
	const home = competitors.find((competitor) => Number(competitor?.side) === 1);
	const away = competitors.find((competitor) => Number(competitor?.side) === 2);
	const gameTime = String(game?.game_time || '');
	const providerStatus = String(game?.status || '').toLowerCase();
	const status = ['finished', 'final', 'result'].includes(providerStatus) ? 'completed' : providerStatus;
	const homeName = String(home?.competition_team?.name || '');
	const awayName = String(away?.competition_team?.name || '');
	return {
		identifier: `N${season}_${game.id}`,
		external_id: String(game.id),
		season: { year: String(season) },
		date: gameTime.slice(0, 10),
		localDate: gameTime.slice(0, 10),
		game_time: gameTime,
		status,
		provider_status: game?.status ?? null,
		competition: game?.competition || game?.phase?.name || null,
		home_team_id: home?.competition_team?.id ?? null,
		away_team_id: away?.competition_team?.id ?? null,
		home_team: homeName,
		away_team: awayName,
		homeTeam: { name: homeName, code: home?.competition_team?.short_name || '' },
		awayTeam: { name: awayName, code: away?.competition_team?.short_name || '' },
		home_score: home?.finalScore ?? null,
		away_score: away?.finalScore ?? null,
	};
}
