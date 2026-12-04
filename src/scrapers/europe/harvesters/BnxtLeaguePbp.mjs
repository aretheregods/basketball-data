/**
 * @file BnxtLeaguePbp.mjs
 * @description Fetches BNXT League play-by-play from the league's own public
 * Sportpress API (bnxtleague.com) and adapts its event code stream to the
 * FIBA-shaped actions the BNXT transformer already consumes.
 *
 * The league feed is the league's own record of the game. It carries every
 * event, including substitutions, and publishes declared starters in the same
 * game's box score, so lineup stints can be derived without a Genius match id.
 * The feed's clock counts up within a period, so the adapter converts it to the
 * count-down clock the transformer expects.
 */

const BNXT_LEAGUE_API_URL = 'https://bnxt.sportpress.info/api/v1';

/**
 * @description Builds the public request headers used by the BNXT League site.
 * @returns {Record<string, string>} Request headers.
 */
export function bnxtLeagueHeaders() {
	return {
		'X-Authorization': process.env.BNXT_API_TOKEN || 'BWSyE7sgg9QAurh2JX9cpjzjGc652BWLuNUS',
		'X-Localization': 'en',
		'Content-Type': 'application/json',
		'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
		'Accept': 'application/json, text/plain, */*'
	};
}

/**
 * @description Joins a Sportpress player object into a display name.
 * @param {Object|null|undefined} player - Sportpress player row.
 * @returns {string} A trimmed first and last name, or an empty string.
 */
function playerDisplayName(player) {
	if (!player || typeof player !== 'object') return '';
	return [player.first_name, player.last_name].filter(Boolean).join(' ').trim();
}

/**
 * @description Converts the league's within-period elapsed clock to the
 * transformer's remaining-period clock.
 * @param {number|string} period - Period number (1-4 regulation, 5+ overtime).
 * @param {number|string} minute - Elapsed minutes within the period.
 * @param {number|string} second - Elapsed seconds within the minute.
 * @returns {string} Remaining clock in `MM:SS` form.
 */
export function bnxtLeagueClock(period, minute, second) {
	const periodSeconds = Number(period) <= 4 ? 600 : 300;
	const elapsed = Number(minute) * 60 + Number(second);
	const remaining = Number.isFinite(elapsed) ? Math.max(0, periodSeconds - elapsed) : periodSeconds;
	const mins = Math.floor(remaining / 60);
	const secs = remaining - mins * 60;
	return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * @description Reads the home and away points scored in each period.
 * The league schedule's `side` 1 is home and `side` 2 is away.
 * @param {Object|null|undefined} schedule - Sportpress schedule record.
 * @returns {{byPeriod: Map<number, {home: number, away: number}>, periods: number[]}} Period scores.
 */
function periodScoresByPeriod(schedule) {
	const competitors = Array.isArray(schedule?.competitors) ? schedule.competitors : [];
	const home = competitors.find((competitor) => Number(competitor?.side) === 1);
	const away = competitors.find((competitor) => Number(competitor?.side) === 2);
	const byPeriod = new Map();
	const periods = new Set();
	for (const row of [...(home?.period_scores || []), ...(away?.period_scores || [])]) {
		const period = Number(row?.period_id);
		if (Number.isFinite(period) && period > 0) periods.add(period);
	}
	for (const period of periods) {
		const homeScore = Number((home?.period_scores || []).find((row) => Number(row?.period_id) === period)?.score || 0);
		const awayScore = Number((away?.period_scores || []).find((row) => Number(row?.period_id) === period)?.score || 0);
		byPeriod.set(period, { home: homeScore, away: awayScore });
	}
	return { byPeriod, periods: [...periods].sort((a, b) => a - b) };
}

/**
 * @description Cumulative score before a period starts.
 * @param {{byPeriod: Map<number, {home: number, away: number}>}} periodScores - Period scores.
 * @param {number} period - Period number.
 * @returns {{home: number, away: number}} Score at the period's start.
 */
function periodStartScore(periodScores, period) {
	let home = 0;
	let away = 0;
	for (const [candidate, score] of periodScores.byPeriod.entries()) {
		if (candidate >= period) continue;
		home += score.home;
		away += score.away;
	}
	return { home, away };
}

/**
 * @description Maps the league's event code and sub-code to a normalized action.
 * @param {number|string} code - `event_code`.
 * @param {number|string} subCode - `event_subcode`.
 * @returns {{actionType: string, success: boolean, subType: string|null}|null} Action mapping, or null for a substitution.
 */
export function mapBnxtLeagueAction(code, subCode) {
	const key = `${Number(code)}_${Number(subCode)}`;
	const mapping = {
		'1000_0': { actionType: '2pt', success: true, subType: null },
		'1000_1': { actionType: '2pt', success: true, subType: 'paint' },
		'1000_2': { actionType: '2pt', success: true, subType: 'jumpshot' },
		'1000_3': { actionType: '3pt', success: true, subType: 'jumpshot' },
		'1000_4': { actionType: 'freethrow', success: true, subType: null },
		'1000_5': { actionType: '2pt', success: true, subType: 'dunk' },
		'1001_0': { actionType: '2pt', success: false, subType: null },
		'1001_1': { actionType: '2pt', success: false, subType: 'paint' },
		'1001_2': { actionType: '2pt', success: false, subType: 'jumpshot' },
		'1001_3': { actionType: '3pt', success: false, subType: 'jumpshot' },
		'1001_4': { actionType: 'freethrow', success: false, subType: null },
		'1001_5': { actionType: '2pt', success: false, subType: 'dunk' },
		'1002_0': { actionType: 'rebound', success: false, subType: 'defensive' },
		'1003_0': { actionType: 'rebound', success: false, subType: 'offensive' },
		'1004_0': { actionType: 'steal', success: false, subType: null },
		'1006_0': { actionType: 'foulon', success: false, subType: null },
		'1008_0': { actionType: 'assist', success: false, subType: null },
		'1009_0': { actionType: 'block', success: false, subType: null },
		'1010_0': { actionType: 'other', success: false, subType: 'block_against' },
		'1020_0': { actionType: 'foul', success: false, subType: 'technical' },
		'1100_0': { actionType: 'other', success: false, subType: 'clock_adjustment' },
		'1101_0': { actionType: 'period', success: false, subType: 'end' },
		'2002_0': { actionType: 'other', success: false, subType: 'team_defensive' },
		'2003_0': { actionType: 'other', success: false, subType: 'team_offensive_rebound' },
		'2004_0': { actionType: 'other', success: false, subType: 'team_steal' },
		'2005_0': { actionType: 'other', success: false, subType: 'team_turnover' },
		'2006_0': { actionType: 'other', success: false, subType: 'team_force_foul' },
		'2007_0': { actionType: 'other', success: false, subType: 'team_foul' },
		'2011_0': { actionType: 'timeout', success: false, subType: 'team' },
		'2020_0': { actionType: 'other', success: false, subType: 'team_technical_foul' }
	};
	if (mapping[key]) return mapping[key];
	if (Number(code) === 1005) return { actionType: 'turnover', success: false, subType: null };
	if (Number(code) === 1007) return { actionType: 'foul', success: false, subType: 'personal' };
	if (Number(code) === 1011) return null;
	return { actionType: 'other', success: false, subType: null };
}

/**
 * @description Extracts the declared starting five from the league's box score.
 * A side whose starter flags do not name five players is returned as it is:
 * the transformer refuses to infer a lineup from event order.
 * @param {Object} rawPayload - Archived league payload.
 * @returns {{home: string[], away: string[]}|null} Starting names, or null when no box score was archived.
 */
export function bnxtLeagueStartingLineups(rawPayload) {
	const boxScore = rawPayload?.data?.boxscore;
	if (!Array.isArray(boxScore) || boxScore.length === 0) return null;
	const startersFor = (isHome) => {
		const team = boxScore.find((row) => Boolean(row?.is_home) === isHome);
		return (team?.players || [])
			.filter((player) => player?.starter === true || player?.starter === 1)
			.map((player) => playerDisplayName(player?.player))
			.filter(Boolean);
	};
	return { home: startersFor(true), away: startersFor(false) };
}

/**
 * @description Adapts the league's event rows to FIBA-shaped actions.
 *
 * Each period is anchored at the rule clock (10:00 regulation, 5:00 overtime)
 * with the cumulative score the league's period scores give for that boundary.
 * A substitution row names the entering and leaving player, so it is split into
 * the provider's separate out and in actions.
 *
 * @param {Object} rawPayload - Archived league payload with `schedule`, `boxscore`, and `events`.
 * @param {{homeTeamId: string|number, awayTeamId: string|number}|null} [canonicalTeams] - Canonical sides.
 * @returns {Object[]} Actions in the transformer's input shape.
 */
export function mapBnxtLeagueActions(rawPayload, canonicalTeams = null) {
	const events = Array.isArray(rawPayload?.data?.events) ? rawPayload.data.events : [];
	const periodScores = periodScoresByPeriod(rawPayload?.data?.schedule);
	const byPeriod = new Map();
	for (const event of events) {
		const period = Number(event?.period || 1);
		if (!byPeriod.has(period)) byPeriod.set(period, []);
		byPeriod.get(period).push(event);
	}
	const teamIdFor = (isHome) => {
		if (canonicalTeams) return String(isHome ? canonicalTeams.homeTeamId : canonicalTeams.awayTeamId);
		return isHome ? '1' : '2';
	};
	const actions = [];
	let sequence = 0;
	for (const period of [...byPeriod.keys()].sort((a, b) => a - b)) {
		const startScore = periodStartScore(periodScores, period);
		// Older seasons zero the running score on some non-scoring rows (period
		// ends in particular). The cumulative score cannot decrease, so a row
		// whose score is below the last known total keeps the last known total.
		let runningHome = startScore.home;
		let runningAway = startScore.away;
		actions.push({
			period,
			gameTime: period <= 4 ? '10:00' : '05:00',
			actionNumber: sequence++,
			tno: 0,
			s1: startScore.home,
			s2: startScore.away,
			actionType: 'period',
			subType: 'start',
			player: ''
		});
		for (const event of byPeriod.get(period)) {
			const rowHome = Number(event?.current_home_score);
			const rowAway = Number(event?.current_away_score);
			if (Number.isFinite(rowHome) && Number.isFinite(rowAway) && rowHome + rowAway >= runningHome + runningAway) {
				runningHome = rowHome;
				runningAway = rowAway;
			}
			const base = {
				period,
				gameTime: bnxtLeagueClock(period, event?.minute, event?.second),
				tno: teamIdFor(Boolean(event?.is_home)),
				s1: runningHome,
				s2: runningAway,
				x: event?.x,
				y: event?.y,
				actionNumber: sequence++
			};
			const mapped = mapBnxtLeagueAction(event?.event_code, event?.event_subcode);
			if (mapped === null) {
				if (event?.player2) {
					actions.push({ ...base, actionNumber: sequence++, actionType: 'substitution', subType: 'out', player: playerDisplayName(event.player2) });
				}
				if (event?.player) {
					actions.push({ ...base, actionNumber: sequence++, actionType: 'substitution', subType: 'in', player: playerDisplayName(event.player) });
				}
				continue;
			}
			actions.push({
				...base,
				...mapped,
				player: playerDisplayName(event?.player)
			});
		}
	}
	return actions;
}

/**
 * @description Maps a league schedule record to the repository's BNXT fixture shape.
 * @param {Object} game - Sportpress schedule record from `/schedule/club/{season}`.
 * @param {string|number} seasonEndYear - BNXT season end year.
 * @returns {Object} Fixture with `external_id`, sides, scores, and period scores.
 * @throws {Error} Throws when the record does not name both competitors.
 */
export function mapBnxtLeagueScheduleGame(game, seasonEndYear) {
	const competitors = Array.isArray(game?.competitors) ? game.competitors : [];
	const home = competitors.find((competitor) => Number(competitor?.side) === 1);
	const away = competitors.find((competitor) => Number(competitor?.side) === 2);
	if (!game?.id || !home || !away) throw new Error(`BNXT League fixture ${game?.id || '?'} is missing a side`);
	const gameTime = String(game.game_time || '');
	return {
		date: gameTime.slice(0, 10),
		time: gameTime.slice(11, 16),
		home_team: home.competition_team?.name || '',
		away_team: away.competition_team?.name || '',
		home_team_id: home.competition_team?.id ?? null,
		away_team_id: away.competition_team?.id ?? null,
		external_id: String(game.id),
		genius_id: game.genius_id ? String(game.genius_id) : null,
		status: game.status,
		home_score: home.finalScore ?? null,
		away_score: away.finalScore ?? null,
		competition_id: game.competition?.id ?? null,
		phase_id: game.phase?.id ?? null,
		season_end_year: String(seasonEndYear),
		game_time: gameTime,
		competitors: competitors.map((competitor) => ({
			side: competitor.side,
			finalScore: competitor.finalScore ?? null,
			competition_team: competitor.competition_team || null,
			period_scores: competitor.period_scores || [],
		})),
	};
}

/**
 * @description Fetches the league's own season fixture list from the BNXT League
 * Sportpress API. `bnxtleague.com` publishes its schedule this way, so no
 * third-party portal is needed to enumerate the season.
 * @param {string|number} seasonEndYear - BNXT season end year, e.g. 2027.
 * @param {typeof fetch} [fetchImpl=fetch] - Fetch implementation, injectable for tests.
 * @returns {Promise<Object[]>} Fixtures across every published phase of the season.
 * @throws {Error} Throws when the season has no published competition or a request fails.
 */
export async function fetchBnxtLeagueSchedule(seasonEndYear, fetchImpl = fetch) {
	const season = String(seasonEndYear);
	const headers = bnxtLeagueHeaders();
	const request = async (path) => {
		const response = await fetchImpl(`${BNXT_LEAGUE_API_URL}${path}${path.includes('?') ? '&' : '?'}lang=en`, { headers });
		if (!response.ok) throw new Error(`BNXT League schedule request failed for ${path}: HTTP ${response.status}`);
		return (await response.json())?.data;
	};
	const seasonCompetitions = await request(`/phase/season/${encodeURIComponent(season)}`);
	if (!Array.isArray(seasonCompetitions) || seasonCompetitions.length === 0) {
		throw new Error(`BNXT League season ${season} has no published competition`);
	}
	const fixtures = [];
	const seen = new Set();
	for (const competition of seasonCompetitions) {
		const phases = Array.isArray(competition?.phases) ? competition.phases : [];
		for (const phase of phases) {
			if (!phase?.id) continue;
			const games = await request(`/schedule/club/${encodeURIComponent(season)}?clubs[0]=1&clubs[1]=2&phase_id=${phase.id}&month=0`);
			if (!Array.isArray(games)) continue;
			for (const game of games) {
				const key = String(game?.id || '');
				if (!key || seen.has(key)) continue;
				seen.add(key);
				fixtures.push(mapBnxtLeagueScheduleGame(game, season));
			}
		}
	}
	return fixtures;
}

/**
 * @description Fetches a game from the BNXT League's own Sportpress API.
 * @param {string|number} gameCode - Sportpress schedule game id (the portal's `external_id`).
 * @param {typeof fetch} [fetchImpl=fetch] - Fetch implementation, injectable for tests.
 * @returns {Promise<{schedule: Object, boxscore: Object[], events: Object[]}>} Provider payload.
 * @throws {Error} Throws when the schedule, box score, or event feed cannot be read.
 */
export async function fetchBnxtLeaguePbp(gameCode, fetchImpl = fetch) {
	if (!gameCode) throw new Error('BNXT League PBP needs a game code');
	const code = encodeURIComponent(String(gameCode));
	const headers = bnxtLeagueHeaders();
	const request = async (path) => {
		const response = await fetchImpl(`${BNXT_LEAGUE_API_URL}${path}${path.includes('?') ? '&' : '?'}lang=en`, { headers });
		if (!response.ok) throw new Error(`BNXT League request failed for game ${gameCode}: HTTP ${response.status}`);
		const payload = await response.json();
		return payload?.data;
	};
	const schedule = await request(`/schedule/find/${code}`);
	const competitionId = schedule?.competition?.id;
	if (!competitionId) throw new Error(`BNXT League game ${gameCode} has no competition identity`);
	const [boxscore, events] = await Promise.all([
		request(`/boxscore/game/${competitionId}/${code}`),
		request(`/film/game/${competitionId}/${code}`)
	]);
	if (!Array.isArray(boxscore) || !Array.isArray(events)) {
		throw new Error(`BNXT League game ${gameCode} returned an invalid payload`);
	}
	return { schedule, boxscore, events };
}

export default fetchBnxtLeaguePbp;
