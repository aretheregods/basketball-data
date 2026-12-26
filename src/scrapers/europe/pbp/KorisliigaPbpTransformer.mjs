/**
 * @file KorisliigaPbpTransformer.mjs
 * @description Transformer for Korisliiga Play-by-Play streams.
 * Parses FIBA regulation and overtime clocks, normalizes Finnish/FIBA action descriptions
 * into standard event codes, tracks substitutions to generate 5-on-5 stint intervals.
 */

import { playerNameSlug } from '#utils';

/**
 * @description Calculates remaining seconds in total game (FIBA regulation = 2400s total, OT = 300s total per period).
 * @param {number} period - Period number (1-4 regulation, 5+ overtime)
 * @param {number} secondsInPeriod - Seconds remaining in current period
 * @returns {number}
 */
export function calculateGameSecondsRemaining(period, secondsInPeriod) {
	if (period <= 4) {
		return ((4 - period) * 600) + secondsInPeriod;
	}
	return secondsInPeriod;
}

/**
 * @description Parses Korisliiga clock string into remaining period seconds (0-600s).
 * Handles formats like "00:09:50", "09:50", "10:00", or numeric seconds.
 * @param {string|number} [clockStr] - Clock value
 * @returns {number} Seconds remaining in period
 */
export function parseKorisliigaClock(clockStr) {
	if (!clockStr) return 0;
	if (typeof clockStr === 'number') return clockStr;

	const str = String(clockStr).trim();
	const providerClock = str.match(/^PT(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
	if (providerClock) {
		return (Number(providerClock[1] || 0) * 60) + Number(providerClock[2] || 0);
	}
	const parts = str.split(':');

	if (parts.length === 3) { // e.g. "00:09:50"
		const mins = parseInt(parts[1], 10);
		const secs = parseFloat(parts[2]);
		if (!isNaN(mins) && !isNaN(secs)) {
			return (mins * 60) + secs;
		}
	} else if (parts.length === 2) { // e.g. "09:50"
		const mins = parseInt(parts[0], 10);
		const secs = parseFloat(parts[1]);
		if (!isNaN(mins) && !isNaN(secs)) {
			return (mins * 60) + secs;
		}
	}

	const numeric = parseFloat(str);
	return isNaN(numeric) ? 0 : numeric;
}

/**
 * @description Normalizes Korisliiga action types, Finnish descriptions and qualifiers into standard event codes.
 * @param {string} actionType
 * @param {boolean} [isSuccessful=false]
 * @param {string} [subType='']
 * @param {string} [description='']
 * @returns {string} Standard event code (3FGM, 2FGM, FTM, etc.)
 */
export function normalizeKorisliigaAction(actionType = '', isSuccessful = false, subType = '', description = '') {
	const typeUpper = String(actionType || '').toUpperCase().trim();
	const subUpper = String(subType || '').toUpperCase().trim();
	const descLower = String(description || '').toLowerCase().trim();

	if (typeUpper === '3P' || typeUpper === '3PT' || typeUpper === 'THREE_POINT' || typeUpper === '3PTR') {
		if (isSuccessful || descLower.includes('onnistunut') || descLower.includes('made') || descLower.includes('sisään')) return '3FGM';
		return '3FGA';
	}

	if (typeUpper === '2P' || typeUpper === '2PT' || typeUpper === 'TWO_POINT' || typeUpper === 'LAYUP' || typeUpper === 'DUNK') {
		if (isSuccessful || descLower.includes('onnistunut') || descLower.includes('made') || descLower.includes('sisään')) return '2FGM';
		return '2FGA';
	}

	if (typeUpper === '1P' || typeUpper === 'FT' || typeUpper === 'FREE_THROW' || typeUpper === 'FREETHROW' || typeUpper === 'VAPARI') {
		if (isSuccessful || descLower.includes('onnistunut') || descLower.includes('made') || descLower.includes('sisään')) return 'FTM';
		return 'FTA';
	}

	if (typeUpper === 'LEVYPALLO' || typeUpper === 'REBOUND' || typeUpper === 'REB') {
		if (subUpper.includes('HYÖKK') || subUpper.includes('OFF') || descLower.includes('hyökkäyslevypallo') || descLower.includes('offensive')) return 'ORB';
		if (subUpper.includes('PUOL') || subUpper.includes('DEF') || descLower.includes('puolustuslevypallo') || descLower.includes('defensive')) return 'DRB';
		return 'DRB';
	}

	if (typeUpper === 'MENETYS' || typeUpper === 'TURNOVER' || typeUpper === 'TOV') {
		return 'TOV';
	}

	if (typeUpper === 'RIISTO' || typeUpper === 'STEAL' || typeUpper === 'STL') {
		return 'STL';
	}

	if (typeUpper === 'VIRHE' || typeUpper === 'FOUL' || typeUpper === 'PF') {
		return 'FOUL';
	}

	if (typeUpper === 'TORJUNTA' || typeUpper === 'BLOCK' || typeUpper === 'BLK') {
		return 'BLK';
	}

	if (typeUpper === 'VAIHTO' || typeUpper === 'SUBSTITUTION' || typeUpper === 'SUB') {
		return 'SUB';
	}

	// Description matching
	if (descLower.includes('3p') || descLower.includes('kolmonen') || descLower.includes('kolmen pisteen')) {
		return (descLower.includes('onnistunut') || descLower.includes('made') || descLower.includes('sisään')) ? '3FGM' : '3FGA';
	}
	if (descLower.includes('2p') || descLower.includes('kakkonen') || descLower.includes('kahden pisteen') || descLower.includes('kuppi') || descLower.includes('donkki')) {
		return (descLower.includes('onnistunut') || descLower.includes('made') || descLower.includes('sisään')) ? '2FGM' : '2FGA';
	}
	if (descLower.includes('vapaaheitto') || descLower.includes('vapari')) {
		return (descLower.includes('onnistunut') || descLower.includes('made') || descLower.includes('sisään')) ? 'FTM' : 'FTA';
	}
	if (descLower.includes('hyökkäyslevypallo')) return 'ORB';
	if (descLower.includes('puolustuslevypallo') || descLower.includes('levypallo')) return 'DRB';
	if (descLower.includes('menetys') || descLower.includes('askeleet')) return 'TOV';
	if (descLower.includes('riisto')) return 'STL';
	if (descLower.includes('virhe')) return 'FOUL';
	if (descLower.includes('torjunta') || descLower.includes('blokki')) return 'BLK';
	if (descLower.includes('vaihto') || descLower.includes('sisään') || descLower.includes('pois')) return 'SUB';

	return typeUpper || 'OTHER';
}

/**
 * Extracts an exact-five starter seed from the official Sportradar statistics tab.
 * Invalid or incomplete provider rosters fail closed; actor order is never used as a substitute.
 * @param {Object} rawPayload
 * @returns {{ fixtureId: string, homeTeamId: string, awayTeamId: string, home: { id: string, name: string }[], away: { id: string, name: string }[] }|null}
 */
export function extractKorisliigaWidgetStarterContext(rawPayload) {
	const fixtureId = String(rawPayload?.providerFixtureId || '');
	const statistics = rawPayload?.providerStatistics?.data;
	if (!fixtureId || statistics?.sub !== 'statistics' || String(statistics?.banner?.fixture?.id || '') !== fixtureId) return null;
	const base = statistics?.statistics?.data?.base;
	const extractSide = (side) => {
		const persons = Array.isArray(base?.[side]?.persons) ? base[side].persons : [];
		const playerGroup = persons.find((group) => String(group.label || '').toLowerCase() === 'players');
		const rows = Array.isArray(playerGroup?.rows) ? playerGroup.rows : [];
		return rows.filter((row) => row.starter === true).map((row) => ({
			id: String(row.personId || ''),
			name: String(row.personName || ''),
			entityId: String(row.entityId || ''),
		}));
	};
	const homeTeamId = String(base?.home?.persons?.find((group) => group.label === 'Players')?.rows?.[0]?.entityId || '');
	const awayTeamId = String(base?.away?.persons?.find((group) => group.label === 'Players')?.rows?.[0]?.entityId || '');
	const homeRows = extractSide('home');
	const awayRows = extractSide('away');
	const validSide = (rows, teamId) => rows.length === 5
		&& new Set(rows.map((row) => row.id)).size === 5
		&& rows.every((row) => row.id && row.name && row.entityId === teamId);
	if (!homeTeamId || !awayTeamId || homeTeamId === awayTeamId || !validSide(homeRows, homeTeamId) || !validSide(awayRows, awayTeamId)) return null;
	return {
		fixtureId,
		homeTeamId,
		awayTeamId,
		home: homeRows.map(({ id, name }) => ({ id, name })),
		away: awayRows.map(({ id, name }) => ({ id, name })),
	};
}

/**
 * @description Builds the provider player-id to roster-identifier crosswalk from
 * the same game's statistics tab.
 *
 * The statistics tab names the player and the roster derives its identifier from
 * that name, so the crosswalk is a name slug rather than an invented mapping. The
 * roster is the naming authority for the identifier, so when the catalog names the
 * same player the roster id wins: a single-letter middle initial (`Tobias E.
 * Rotegård`) is a name difference the statistics tab does not carry, not a
 * different player. A name that matches no roster row, or more than one, stays a
 * provider id and fails identity rather than being guessed.
 *
 * @param {Object} rawPayload - Raw Korisliiga widget payload.
 * @param {Object[]|null} [rosterPlayers] - Catalog players for the game.
 * @returns {Map<string, string>} Provider person id to roster identifier.
 */
export function korisliigaPlayerIds(rawPayload, rosterPlayers = null) {
	const ids = new Map();
	const base = rawPayload?.providerStatistics?.data?.statistics?.data?.base;
	const normalizeName = (value) => String(value || '')
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, ' ')
		.trim()
		.split(/\s+/)
		.filter((token) => token.length > 1);
	const roster = (Array.isArray(rosterPlayers) ? rosterPlayers : []).map((player) => ({
		id: String(player?.player_id ?? player?.id ?? ''),
		key: normalizeName(player?.player_name ?? player?.name).join(' '),
	}));
	for (const side of ['home', 'away']) {
		const groups = Array.isArray(base?.[side]?.persons) ? base[side].persons : [];
		const playerGroup = groups.find((group) => String(group.label || '').toLowerCase() === 'players');
		for (const row of Array.isArray(playerGroup?.rows) ? playerGroup.rows : []) {
			const id = String(row?.personId || '');
			const name = String(row?.personName || '');
			if (!id || !name) continue;
			const key = normalizeName(name).join(' ');
			const matches = roster.filter((player) => player.key === key);
			ids.set(id, matches.length === 1 ? matches[0].id : playerNameSlug(name));
		}
	}
	return ids;
}

/**
 * @description Lineup State Machine for Korisliiga PBP events.
 * Groups events by period and constructs 5-on-5 stint intervals.
 *
 * The provider declares the opening five, so the machine starts from it; it never
 * seats the first actor it sees. A lineup is carried across a period break and a
 * substitution is the only event that changes it. An interval where either side
 * does not hold exactly five players is not scored as a stint rather than assumed.
 *
 * @param {string} gameId - Canonical game identifier.
 * @param {string} competitionId - Competition label.
 * @param {Object[]} events - Transformed events.
 * @param {{home: string[], away: string[]}|null} starters - Declared opening five.
 * @returns {Object[]} Stint rows.
 */
function buildStintsFromEvents(gameId, competitionId, events, starters = null, teamIds = null) {
	const stints = [];

	// The fixture declares which entity is home. Deriving home from the first
	// event's team swaps the sides whenever the first logged action belongs to
	// the away team, which then applies substitutions to the wrong lineup.
	let homeTeamId = teamIds?.homeTeamId || null;
	let awayTeamId = teamIds?.awayTeamId || null;

	if (!homeTeamId || !awayTeamId) {
		for (const evt of events) {
			if (evt.team_id) {
				if (!homeTeamId) {
					homeTeamId = evt.team_id;
				} else if (!awayTeamId && evt.team_id !== homeTeamId) {
					awayTeamId = evt.team_id;
				}
			}
			if (homeTeamId && awayTeamId) break;
		}
	}

	const periodMap = new Map();
	for (const evt of events) {
		if (!periodMap.has(evt.period)) {
			periodMap.set(evt.period, []);
		}
		periodMap.get(evt.period).push(evt);
	}

	// A declared five that is missing, duplicated or short is an unusable source,
	// so the machine emits no stints instead of seeding from event actors.
	let homeLineup = new Set(starters?.home || []);
	let awayLineup = new Set(starters?.away || []);

	for (const [period, pEvents] of periodMap.entries()) {
		let stintIndex = 1;

		// A later period opens with a declared five-for-five swap at the rule's
		// clock. Applying the swap row by row to the carried lineup can leave
		// four or six players when an out and an in disagree, so the declared
		// entering five is the period's starting five. Only an exact five on
		// both sides is used; a partial swap falls back to the carried lineup.
		const openingSeconds = period <= 4 ? 600 : 300;
		const openingSkip = new Set();
		if (period > 1) {
			const openingSubs = pEvents.filter((evt) => {
				const t = String(evt.event_type || '').toUpperCase();
				const s = String(evt.sub_type || '').toUpperCase();
				const d = String(evt.description || '').toLowerCase();
				return evt.seconds_remaining === openingSeconds && (t === 'SUB' || s === 'IN' || s === 'OUT' ||
					d.includes('vaihto') || d.includes('sisään') || d.includes('pois'));
			});
			const entering = (teamId) => [...new Set(openingSubs
				.filter((evt) => evt.team_id === teamId && String(evt.sub_type || '').toUpperCase() === 'IN' && evt.player_id)
				.map((evt) => evt.player_id))];
			const homeFive = entering(homeTeamId);
			const awayFive = entering(awayTeamId);
			if (homeFive.length === 5 && awayFive.length === 5) {
				homeLineup = new Set(homeFive);
				awayLineup = new Set(awayFive);
				for (const evt of openingSubs) openingSkip.add(evt);
			}
		}

		// A period starts on the rule's clock, not on its first event. The
		// declared five is already on court at the period boundary, so the
		// seconds before the first event belong to that lineup rather than to no
		// lineup at all.
		let stintStartClock = period <= 4 ? '10:00' : '05:00';
		let stintStartSecs = period <= 4 ? 600 : 300;
		let stintStartHomePts = pEvents[0]?.home_score || 0;
		let stintStartAwayPts = pEvents[0]?.away_score || 0;
		let stintFga = 0;
		let stintFta = 0;
		let stintOreb = 0;
		let stintTov = 0;

		let runningHomeScore = stintStartHomePts;
		let runningAwayScore = stintStartAwayPts;

		// The 2026 fixture tab lists the entering player before the departing one at
		// the same clock. A full five has no slot for the entering player, so it is
		// held until the matching out frees one; dropping it empties the lineup and
		// no later stint can form. An unmatched hold is discarded with the period.
		const pendingIns = new Map([['home', []], ['away', []]]);
		const stintKeys = new Set();

		const pushStint = (durationSecs, endClock, homeScore, awayScore, possEst) => {
			const key = [
				period, stintStartClock, endClock,
				JSON.stringify(Array.from(homeLineup).sort()),
				JSON.stringify(Array.from(awayLineup).sort()),
			].join('|');
			if (stintKeys.has(key)) return;
			stintKeys.add(key);
			stints.push({
				stint_id: `${competitionId}_${gameId}_stint_${period}_${stintIndex}`,
				game_id: String(gameId),
				competition_id: competitionId,
				period: Number(period),
				start_clock: stintStartClock,
				end_clock: endClock,
				duration_seconds: durationSecs,
				home_lineup_hash: JSON.stringify(Array.from(homeLineup).sort()),
				away_lineup_hash: JSON.stringify(Array.from(awayLineup).sort()),
				home_pts: homeScore - stintStartHomePts,
				away_pts: awayScore - stintStartAwayPts,
				possessions: possEst
			});
			stintIndex += 1;
		};

		for (let i = 0; i < pEvents.length; i++) {
			const evt = pEvents[i];
			if (openingSkip.has(evt)) continue;

			if (evt.home_score > 0) runningHomeScore = evt.home_score;
			if (evt.away_score > 0) runningAwayScore = evt.away_score;

			const typeUpper = String(evt.event_type || '').toUpperCase();

			if (['2FGM', '2FGA', '3FGM', '3FGA', 'FGM', 'FGA'].some(t => typeUpper.includes(t))) {
				stintFga++;
			} else if (['FTM', 'FTA', 'FT'].some(t => typeUpper.includes(t))) {
				stintFta++;
			} else if (['ORB', 'OFFENSE_REBOUND'].some(t => typeUpper.includes(t))) {
				// A rebound directly after a missed free throw is a dead-ball rebound:
				// the provider logs it, but the ball was not live and the official box
				// score never counts it as an offensive rebound. Subtracting it would
				// deflate the possession estimate, so the event stays in the stream
				// and only its possession weight is withheld.
				const previousEvent = pEvents[i - 1];
				const followsMissedFreeThrow = previousEvent !== undefined
					&& String(previousEvent.event_type || '').toUpperCase().includes('FTA');
				if (!followsMissedFreeThrow) stintOreb++;
			} else if (['TOV', 'TO', 'TURNOVER'].some(t => typeUpper.includes(t))) {
				stintTov++;
			}

			const subTypeUpper = String(evt.sub_type || '').toUpperCase();
			const descLower = String(evt.description || '').toLowerCase();
			const isSub = typeUpper === 'SUB' || subTypeUpper === 'IN' || subTypeUpper === 'OUT' ||
				descLower.includes('vaihto') || descLower.includes('sisään') || descLower.includes('pois');

			if (isSub) {
				const durationSecs = Math.max(0, stintStartSecs - evt.seconds_remaining);
				const possEst = Math.max(0, Number((stintFga + (0.44 * stintFta) - stintOreb + stintTov).toFixed(1)));


				// Only an interval where both sides hold exactly five players is a
				// lineup stint. A half-completed substitution interval is skipped and
				// its points are not carried into the next one.
				if (homeLineup.size === 5 && awayLineup.size === 5 && durationSecs > 0) {
					pushStint(durationSecs, evt.clock, runningHomeScore, runningAwayScore, possEst);
				}
				// Several provider substitution rows can share one clock, with scoring
				// rows between them (for example free throws before the second team's
				// swap). A zero-duration row changes the lineup but not the interval
				// boundary, so it must not reset the score and possession baseline.
				if (durationSecs > 0) {
					stintStartClock = evt.clock;
					stintStartSecs = evt.seconds_remaining;
					stintStartHomePts = runningHomeScore;
					stintStartAwayPts = runningAwayScore;
					stintFga = 0;
					stintFta = 0;
					stintOreb = 0;
					stintTov = 0;
				}
			}

			if (evt.player_id) {
				const isHome = evt.team_id ? evt.team_id === homeTeamId : homeLineup.has(evt.player_id);
				const isAway = evt.team_id ? evt.team_id === awayTeamId : awayLineup.has(evt.player_id);

				if (isSub) {
					const isOut = descLower.includes('pois') || subTypeUpper === 'OUT';
					const side = isHome ? 'home' : isAway ? 'away' : null;
					if (isOut) {
						if (isHome) homeLineup.delete(evt.player_id);
						if (isAway) awayLineup.delete(evt.player_id);
						const waiting = side ? pendingIns.get(side) : null;
						const lineup = side === 'home' ? homeLineup : awayLineup;
						if (waiting?.length && lineup.size < 5) {
							lineup.add(waiting.shift());
						}
					} else {
						if (isHome && homeLineup.size < 5) homeLineup.add(evt.player_id);
						else if (isAway && awayLineup.size < 5) awayLineup.add(evt.player_id);
						else if (!isHome && !isAway) {
							if (homeLineup.size < 5) homeLineup.add(evt.player_id);
							else if (awayLineup.size < 5) awayLineup.add(evt.player_id);
						} else if (side) {
							pendingIns.get(side).push(evt.player_id);
						}
					}
				}
			}
		}

		// The period's final interval runs to its rule clock: the seconds after
		// the last event are still played by the same five.
		if (stintStartSecs > 0 && homeLineup.size === 5 && awayLineup.size === 5) {
			const possEst = Math.max(0, Number((stintFga + (0.44 * stintFta) - stintOreb + stintTov).toFixed(1)));
			pushStint(stintStartSecs, '00:00', runningHomeScore, runningAwayScore, possEst);
		} else if (
			stintStartSecs === 0 &&
			(runningHomeScore !== stintStartHomePts || runningAwayScore !== stintStartAwayPts)
		) {
			// Free throws logged at 00:00 after the period's last substitution have
			// zero duration. Attach those boundary points to the period's last
			// positive-duration stint instead of dropping them with a zero-length row.
			const deltaHome = runningHomeScore - stintStartHomePts;
			const deltaAway = runningAwayScore - stintStartAwayPts;
			for (let index = stints.length - 1; index >= 0; index--) {
				if (Number(stints[index].period) === Number(period)) {
					stints[index] = {
						...stints[index],
						home_pts: stints[index].home_pts + deltaHome,
						away_pts: stints[index].away_pts + deltaAway
					};
					break;
				}
			}
		}
	}

	return stints;
}

/**
 * @description Applies the roster crosswalk and the declared opening five to event rows.
 *
 * Every wire shape the provider serves resolves to the same rule: a player the
 * crosswalk names becomes its roster identifier and a player it does not name stays
 * a provider id, and only a declared, distinct opening five on both sides can
 * produce lineup stints. A first actor is not a lineup.
 *
 * @param {string} gameId - Canonical game identifier.
 * @param {string} competitionId - Competition label.
 * @param {Object[]} events - Transformed event rows.
 * @param {Object|null} starterContext - Declared opening five.
 * @param {Map<string, string>|null} playerIdById - Provider id to roster identifier.
 * @returns {{ events: Object[], stints: Object[] }}
 */
function attachLineups(gameId, competitionId, events, starterContext, playerIdById) {
	const resolvePlayer = (value) => {
		const id = String(value || '');
		if (!id) return null;
		return (playerIdById && playerIdById.get(id)) || id;
	};
	for (const event of events) {
		event.player_id = resolvePlayer(event.player_id);
		event.secondary_player_id = resolvePlayer(event.secondary_player_id);
	}

	const seeded = starterContext
		? {
			home: starterContext.home.map((player) => resolvePlayer(player.id)).filter(Boolean),
			away: starterContext.away.map((player) => resolvePlayer(player.id)).filter(Boolean),
		}
		: null;
	const startersValid = Boolean(seeded)
		&& seeded.home.length === 5
		&& seeded.away.length === 5
		&& new Set(seeded.home).size === 5
		&& new Set(seeded.away).size === 5;
	if (!startersValid) return { events, stints: [] };

	const teamIds = starterContext
		? { homeTeamId: starterContext.homeTeamId, awayTeamId: starterContext.awayTeamId }
		: null;
	return { events, stints: buildStintsFromEvents(gameId, competitionId, events, seeded, teamIds) };
}

/**
 * @description Transforms raw Korisliiga play-by-play payload into standardized event rows and stint intervals.
 *
 * Lineups need two provider sources the payload does not join by itself: the
 * declared opening five from the statistics tab and a provider-id to roster
 * identifier crosswalk built from the same tab's player names. Without both, the
 * events are still reported and no stint is derived.
 *
 * @param {string} gameId - Game identifier
 * @param {Object} rawPayload - Raw Korisliiga play-by-play payload object
 * @param {Object|null} [starterContext] - Declared opening five from the statistics tab.
 * @param {Map<string, string>|null} [playerIdById] - Provider person id to roster identifier.
 * @returns {{ events: Object[], stints: Object[] }}
 */
export function transformKorisliigaPbp(gameId, rawPayload, starterContext = null, playerIdById = null) {
	if (!rawPayload) return { events: [], stints: [] };
	if (rawPayload.source === 'sportradar_widget_pbp') {
		const providerData = rawPayload.providerResponse?.data;
		const periods = Array.isArray(providerData?.periodData) ? providerData.periodData : [];
		const fixture = providerData?.banner?.fixture || providerData?.fixture;
		const fixtureId = String(fixture?.id || fixture?.fixtureId || '');
		const competitors = Array.isArray(fixture?.competitors) ? fixture.competitors : [];
		const home = competitors.find((team) => team.isHome === true);
		const away = competitors.find((team) => team.isHome === false);
		if (!fixtureId || fixtureId !== String(rawPayload.providerFixtureId || '') || !home?.entityId || !away?.entityId) {
			return { events: [], stints: [] };
		}

		const cleanGameId = String(gameId || '').trim();
		const competitionId = rawPayload.competitionId || 'KORISLIIGA';
		const runningScore = { home: 0, away: 0 };
		const events = [];
		const providerEvents = periods.flatMap((period) =>
			(Array.isArray(period.events) ? period.events : []).map((event) => ({ ...event, periodId: event.periodId ?? period.periodId }))
		);
		// The widget appends late-logged corrections (notably substitutions) to the end of a
		// period, so source order is not chronological. Stints built in that order overlap and
		// count live time twice. Sort by period then descending clock; a stable sort preserves
		// the provider's order for events at the same clock, including an out/in pair.
		providerEvents.sort((a, b) => {
			const periodDelta = Number(a.periodId) - Number(b.periodId);
			if (periodDelta !== 0) return periodDelta;
			return parseKorisliigaClock(b.clock) - parseKorisliigaClock(a.clock);
		});

		for (let index = 0; index < providerEvents.length; index++) {
			const action = providerEvents[index];
			const period = Number(action.periodId);
			const secondsRemaining = parseKorisliigaClock(action.clock);
			const clockMinutes = Math.floor(secondsRemaining / 60);
			const clockSeconds = secondsRemaining - (clockMinutes * 60);
			const clockRemainder = Number.isInteger(clockSeconds)
				? String(clockSeconds).padStart(2, '0')
				: clockSeconds.toFixed(3).replace(/0+$/, '').replace(/\.$/, '').padStart(2, '0');
			const clock = `${String(clockMinutes).padStart(2, '0')}:${clockRemainder}`;
			const actionType = String(action.eventType || '');
			const eventType = normalizeKorisliigaAction(actionType, action.success === true, action.eventSubType || '', action.desc || '');
			const teamId = action.entityId ? String(action.entityId) : null;
			const snapshot = action.scores && typeof action.scores === 'object' ? action.scores : null;
			const homeSnapshot = Number(snapshot?.[home.entityId]);
			const awaySnapshot = Number(snapshot?.[away.entityId]);
			if (Number.isFinite(homeSnapshot)) runningScore.home = homeSnapshot;
			if (Number.isFinite(awaySnapshot)) runningScore.away = awaySnapshot;

			events.push({
				event_id: `${competitionId}_${cleanGameId}_korisliiga_pbp_${action.eventId || index}`,
				game_id: cleanGameId,
				competition_id: competitionId,
				period,
				clock,
				seconds_remaining: secondsRemaining,
				game_seconds_remaining: calculateGameSecondsRemaining(period, secondsRemaining),
				event_type: eventType,
				sub_type: action.eventSubType || null,
				team_id: teamId,
				player_id: action.personId ? String(action.personId) : null,
				secondary_player_id: null,
				description: String(action.desc || actionType),
				home_score: runningScore.home,
				away_score: runningScore.away,
				loc_x: action.x ?? null,
				loc_y: action.y ?? null,
				shot_distance: null,
				is_scoring_play: ['2FGM', '3FGM', 'FTM'].includes(eventType) ? 1 : 0,
			});
		}

		return attachLineups(cleanGameId, competitionId, events, starterContext, playerIdById);
	}
	// Period score summaries are not play-by-play. Keep them in the immutable
	// raw archive, but don't derive event rows or lineup stints from quarter totals.
	if (rawPayload.source === 'period_scores') return { events: [], stints: [] };

	const cleanGameId = String(gameId || '').trim();
	const seasonYear = rawPayload.seasonYear || '2024';
	const competitionId = rawPayload.competitionId || `KORISLIIGA${seasonYear}`;

	let rawActions = [];

	if (rawPayload.source === 'fiba_livestats' || (rawPayload.data && rawPayload.data.pbp) || (rawPayload.pbp && Array.isArray(rawPayload.pbp))) {
		rawActions = rawPayload.data?.pbp || rawPayload.pbp || [];
	} else if (Array.isArray(rawPayload.actions)) {
		rawActions = rawPayload.actions;
	} else if (Array.isArray(rawPayload.events)) {
		rawActions = rawPayload.events;
	}

	if (!Array.isArray(rawActions)) {
		return { events: [], stints: [] };
	}

	// Sort actions chronologically
	const actions = rawActions.slice().sort((a, b) => {
		if (a.actionNumber !== undefined && b.actionNumber !== undefined) {
			return (a.actionNumber ?? 0) - (b.actionNumber ?? 0);
		}
		if (a.id !== undefined && b.id !== undefined && typeof a.id === 'number' && typeof b.id === 'number') {
			return a.id - b.id;
		}
		const pA = parseInt(a.period || 1, 10);
		const pB = parseInt(b.period || 1, 10);
		if (pA !== pB) return pA - pB;

		const clockA = parseKorisliigaClock(a.gameTime || a.clock || a.gt || a.time);
		const clockB = parseKorisliigaClock(b.gameTime || b.clock || b.gt || b.time);
		return clockB - clockA;
	});

	const events = [];
	let runningHomeScore = 0;
	let runningAwayScore = 0;

	for (let i = 0; i < actions.length; i++) {
		const action = actions[i];

		const period = parseInt(action.period || 1, 10);
		const rawClock = action.gameTime || action.clock || action.gt || action.time || "10:00";
		let clockStr = String(rawClock);
		if (clockStr.startsWith("00:")) {
			clockStr = clockStr.substring(3);
		}

		const secondsRemaining = parseKorisliigaClock(rawClock);
		const gameSecondsRemaining = calculateGameSecondsRemaining(period, secondsRemaining);

		if (action.s1 !== undefined && action.s1 !== null) {
			runningHomeScore = parseInt(action.s1, 10);
		} else if (action.homeScore !== undefined && action.homeScore !== null) {
			runningHomeScore = parseInt(action.homeScore, 10);
		} else if (action.homeTeamPoints !== undefined && action.homeTeamPoints !== null) {
			runningHomeScore = parseInt(action.homeTeamPoints, 10);
		}

		if (action.s2 !== undefined && action.s2 !== null) {
			runningAwayScore = parseInt(action.s2, 10);
		} else if (action.awayScore !== undefined && action.awayScore !== null) {
			runningAwayScore = parseInt(action.awayScore, 10);
		} else if (action.guestTeamPoints !== undefined && action.guestTeamPoints !== null) {
			runningAwayScore = parseInt(action.guestTeamPoints, 10);
		}

		const actionType = action.actionType || action.type || '';
		const isSuccess = action.success === 1 || action.isSuccessful === true || action.success === true;
		const subType = action.subType || (action.qualifiers ? action.qualifiers.join(',') : '');
		const desc = action.description || action.desc || action.text || '';

		const eventType = normalizeKorisliigaAction(actionType, isSuccess, subType, desc);
		const isScoring = ['2FGM', '3FGM', 'FTM'].includes(eventType) ? 1 : 0;

		const teamId = action.teamId ? String(action.teamId) : (action.tno ? String(action.tno) : null);
		const playerId = action.playerId ? String(action.playerId) : (action.player ? String(action.player) : (action.personId ? String(action.personId) : null));
		const secondaryPlayerId = action.secondaryPlayerId ? String(action.secondaryPlayerId) : (action.assistPlayer ? String(action.assistPlayer) : null);

		const actionId = action.actionNumber || action.id || i;

		events.push({
			event_id: `${competitionId}_${cleanGameId}_korisliiga_pbp_${actionId}_${i}`,
			game_id: cleanGameId,
			competition_id: competitionId,
			period,
			clock: String(clockStr),
			seconds_remaining: secondsRemaining,
			game_seconds_remaining: gameSecondsRemaining,
			event_type: eventType,
			sub_type: subType || null,
			team_id: teamId,
			player_id: playerId,
			secondary_player_id: secondaryPlayerId,
			description: String(desc || actionType || ''),
			home_score: runningHomeScore,
			away_score: runningAwayScore,
			loc_x: action.coordinates?.x ?? action.loc_x ?? action.x ?? null,
			loc_y: action.coordinates?.y ?? action.loc_y ?? action.y ?? null,
			shot_distance: action.shotDistance ?? action.distance ?? null,
			is_scoring_play: isScoring
		});
	}

	return attachLineups(cleanGameId, competitionId, events, starterContext, playerIdById);
}
