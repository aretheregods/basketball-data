/**
 * @file BnxtPbpTransformer.mjs
 * @description Transformer for BNXT League Play-by-Play streams.
 * Parses FIBA regulation and overtime clocks, normalizes event codes,
 * tracks substitutions to generate 5-on-5 stint intervals. Supports both
 * Genius Sports / FIBA LiveStats format and direct REST actions.
 */

import { bnxtLeagueStartingLineups, mapBnxtLeagueActions } from '../harvesters/BnxtLeaguePbp.mjs';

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
 * Resolves the chronological period number for one provider action.
 *
 * FIBA LiveStats restarts ``period`` at 1 for every overtime and labels the
 * phase in ``periodType`` (``REGULAR`` / ``OVERTIME``). Sorting or keying on the
 * raw number places overtime rows inside regulation, which corrupts the running
 * score and quarantines the whole game. Overtime periods therefore continue
 * after the fourth regulation period. A payload that already numbers overtime
 * periods 5 and up is left untouched.
 *
 * @param {{period?: number|string, periodType?: string}} action - Provider action row.
 * @returns {number} Chronological period (1-4 regulation, 5+ overtime).
 */
export function bnxtActionPeriod(action) {
	const parsed = parseInt(action?.period ?? 1, 10);
	const period = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
	const periodType = String(action?.periodType || '').toUpperCase();
	return periodType === 'OVERTIME' && period <= 4 ? 4 + period : period;
}

/**
 * @description Parses BNXT clock string into remaining period seconds (0-600s).
 * Handles formats like "00:09:40", "09:40", "10:00", or numeric seconds.
 * @param {string|number} [clockStr] - Clock value
 * @returns {number} Seconds remaining in period
 */
export function parseBnxtClock(clockStr) {
	if (!clockStr) return 0;
	if (typeof clockStr === 'number') return clockStr;

	const str = String(clockStr).trim();
	const parts = str.split(':');

	if (parts.length === 3) { // e.g. "00:09:40"
		const mins = parseInt(parts[1], 10);
		const secs = parseFloat(parts[2]);
		if (!isNaN(mins) && !isNaN(secs)) {
			return (mins * 60) + secs;
		}
	} else if (parts.length === 2) { // e.g. "09:40"
		const mins = parseInt(parts[0], 10);
		const secs = parseFloat(parts[1]);
		if (!isNaN(mins) && !isNaN(secs)) {
			return (mins * 60) + secs;
		}
	}

	const numeric = parseFloat(str);
	return isNaN(numeric) ? 0 : numeric;
}

function normalizeFibaActorName(value) {
	return typeof value === 'string' && value.trim() ? value.trim().toLocaleLowerCase('en-US') : value;
}

/**
 * @description Normalizes BNXT/FIBA action descriptions or type codes to standard event codes.
 * @param {string} actionType
 * @param {boolean} [isSuccessful=false]
 * @param {string} [subType='']
 * @param {string} [description='']
 * @returns {string} Standard event code (3FGM, 2FGM, FTM, etc.)
 */
export function normalizeBnxtAction(actionType = '', isSuccessful = false, subType = '', description = '') {
	const typeUpper = String(actionType || '').toUpperCase().trim();
	const subUpper = String(subType || '').toUpperCase().trim();
	const descLower = String(description || '').toLowerCase().trim();

	// FIBA LiveStats actionType codes: "3pt", "2pt", "freethrow", "rebound", "turnover", "steal", "foul", "block", "sub"
	if (typeUpper === '3PT' || typeUpper === 'THREE_POINT_MADE' || typeUpper === 'THREE_POINT_ATTEMPT' || typeUpper === '3PTR') {
		if (typeUpper === 'THREE_POINT_MADE' || isSuccessful || descLower.includes('made') || descLower.includes('scored')) return '3FGM';
		return '3FGA';
	}

	if (typeUpper === '2PT' || typeUpper === 'TWO_POINT_MADE' || typeUpper === 'TWO_POINT_ATTEMPT' || typeUpper === '2PTR' || typeUpper === 'LAYUP' || typeUpper === 'DUNK') {
		if (typeUpper === 'TWO_POINT_MADE' || isSuccessful || descLower.includes('made') || descLower.includes('scored')) return '2FGM';
		return '2FGA';
	}

	if (typeUpper === 'FREETHROW' || typeUpper === 'FREE_THROW' || typeUpper === 'FT') {
		if (isSuccessful || descLower.includes('made') || descLower.includes('scored')) return 'FTM';
		return 'FTA';
	}

	if (typeUpper === 'REBOUND' || typeUpper === 'REB') {
		if (subUpper.includes('OFF') || descLower.includes('offensive')) return 'ORB';
		if (subUpper.includes('DEF') || descLower.includes('defensive')) return 'DRB';
		return 'DRB';
	}

	if (typeUpper === 'TURNOVER' || typeUpper === 'TOV' || typeUpper === 'TO') {
		return 'TOV';
	}

	if (typeUpper === 'STEAL' || typeUpper === 'STL') {
		return 'STL';
	}

	if (typeUpper === 'FOUL' || typeUpper === 'PF') {
		return 'FOUL';
	}

	if (typeUpper === 'BLOCK' || typeUpper === 'BLK') {
		return 'BLK';
	}

	if (typeUpper === 'SUBSTITUTION' || typeUpper === 'SUB') {
		return 'SUB';
	}

	// Description fallback matching
	if (descLower.includes('3pt') || descLower.includes('3-pt') || descLower.includes('three point')) {
		return (descLower.includes('made') || descLower.includes('score')) ? '3FGM' : '3FGA';
	}
	if (descLower.includes('2pt') || descLower.includes('layup') || descLower.includes('dunk') || descLower.includes('two point')) {
		return (descLower.includes('made') || descLower.includes('score')) ? '2FGM' : '2FGA';
	}
	if (descLower.includes('free throw') || descLower.includes('freethrow')) {
		return (descLower.includes('made') || descLower.includes('score')) ? 'FTM' : 'FTA';
	}
	if (descLower.includes('offensive rebound')) return 'ORB';
	if (descLower.includes('defensive rebound') || descLower.includes('rebound')) return 'DRB';
	if (descLower.includes('turnover')) return 'TOV';
	if (descLower.includes('steal')) return 'STL';
	if (descLower.includes('foul')) return 'FOUL';
	if (descLower.includes('block')) return 'BLK';
	if (descLower.includes('substitution') || descLower.includes('sub in') || descLower.includes('sub out')) return 'SUB';

	return typeUpper || 'OTHER';
}

/**
 * @description Lineup State Machine for BNXT PBP events.
 * Groups events by period and constructs 5-on-5 stint intervals.
 * @param {string} gameId
 * @param {string} competitionId
 * @param {Object[]} events
 * @returns {Object[]}
 */
function buildStintsFromEvents(gameId, competitionId, events, canonicalTeams = null, sourceStarters = null) {
	const stints = [];

	let homeTeamId = canonicalTeams?.homeTeamId ? String(canonicalTeams.homeTeamId) : null;
	let awayTeamId = canonicalTeams?.awayTeamId ? String(canonicalTeams.awayTeamId) : null;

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

	const periodMap = new Map();
	for (const evt of events) {
		if (!periodMap.has(evt.period)) {
			periodMap.set(evt.period, []);
		}
		periodMap.get(evt.period).push(evt);
	}

	let homeLineup = new Set(sourceStarters?.home || []);
	let awayLineup = new Set(sourceStarters?.away || []);
	const hasSourceStarterRoster = sourceStarters !== null;
	const validSourceStarters = !hasSourceStarterRoster || (homeLineup.size === 5 && awayLineup.size === 5);
	const trackLineups = validSourceStarters;
	if (!validSourceStarters) {
		homeLineup.clear();
		awayLineup.clear();
	}

	for (const [period, pEvents] of periodMap.entries()) {
		let stintIndex = 1;

		let stintStartClock = pEvents[0]?.clock || (period <= 4 ? "10:00" : "05:00");
		let stintStartSecs = pEvents[0]?.seconds_remaining ?? (period <= 4 ? 600 : 300);
		let stintStartHomePts = pEvents[0]?.home_score || 0;
		let stintStartAwayPts = pEvents[0]?.away_score || 0;
		let stintFga = 0;
		let stintFta = 0;
		let stintOreb = 0;
		let stintTov = 0;

		let runningHomeScore = stintStartHomePts;
		let runningAwayScore = stintStartAwayPts;

		for (let i = 0; i < pEvents.length; i++) {
			const evt = pEvents[i];

			if (evt.home_score > 0) runningHomeScore = evt.home_score;
			if (evt.away_score > 0) runningAwayScore = evt.away_score;

			const typeUpper = String(evt.event_type || '').toUpperCase();

			if (['2FGM', '2FGA', '3FGM', '3FGA', 'FGM', 'FGA'].some(t => typeUpper.includes(t))) {
				stintFga++;
			} else if (['FTM', 'FTA', 'FT'].some(t => typeUpper.includes(t))) {
				stintFta++;
			} else if (['ORB', 'OFFENSE_REBOUND'].some(t => typeUpper.includes(t))) {
				stintOreb++;
			} else if (['TOV', 'TO', 'TURNOVER'].some(t => typeUpper.includes(t))) {
				stintTov++;
			}

			const subTypeUpper = String(evt.sub_type || '').toUpperCase();
			const descLower = String(evt.description || '').toLowerCase();
			const isSub = typeUpper === 'SUB' || subTypeUpper === 'IN' || subTypeUpper === 'OUT' ||
				descLower.includes('substitution') || descLower.includes('sub in') || descLower.includes('sub out');

			if (isSub || i === pEvents.length - 1) {
				const durationSecs = Math.max(0, stintStartSecs - evt.seconds_remaining);
				const possEst = Math.max(0, Number((stintFga + (0.44 * stintFta) - stintOreb + stintTov).toFixed(1)));

				const homeArray = Array.from(homeLineup).sort();
				const awayArray = Array.from(awayLineup).sort();

				stints.push({
					stint_id: `${competitionId}_${gameId}_stint_${period}_${stintIndex}`,
					game_id: String(gameId),
					competition_id: competitionId,
					period: Number(period),
					start_clock: stintStartClock,
					end_clock: evt.clock,
					duration_seconds: durationSecs,
					home_lineup_hash: JSON.stringify(homeArray),
					away_lineup_hash: JSON.stringify(awayArray),
					home_pts: runningHomeScore - stintStartHomePts,
					away_pts: runningAwayScore - stintStartAwayPts,
					possessions: possEst
				});

				stintIndex++;
				stintStartClock = evt.clock;
				stintStartSecs = evt.seconds_remaining;
				stintStartHomePts = runningHomeScore;
				stintStartAwayPts = runningAwayScore;
				stintFga = 0;
				stintFta = 0;
				stintOreb = 0;
				stintTov = 0;
			}

			if (trackLineups && evt.player_id) {
				const isHome = evt.team_id ? evt.team_id === homeTeamId : homeLineup.has(evt.player_id);
				const isAway = evt.team_id ? evt.team_id === awayTeamId : awayLineup.has(evt.player_id);

				if (isSub) {
					const isOut = descLower.includes('sub out') || subTypeUpper === 'OUT';
					if (isOut) {
						if (isHome) homeLineup.delete(evt.player_id);
						if (isAway) awayLineup.delete(evt.player_id);
					} else {
						if (isHome && homeLineup.size < 5) homeLineup.add(evt.player_id);
						else if (isAway && awayLineup.size < 5) awayLineup.add(evt.player_id);
						else if (!isHome && !isAway) {
							if (homeLineup.size < 5) homeLineup.add(evt.player_id);
							else if (awayLineup.size < 5) awayLineup.add(evt.player_id);
						}
					}
				} else {
					if (isHome) {
						if (homeLineup.size < 5) homeLineup.add(evt.player_id);
					} else if (isAway) {
						if (awayLineup.size < 5) awayLineup.add(evt.player_id);
					} else {
						if (homeLineup.size < 5) homeLineup.add(evt.player_id);
						else if (awayLineup.size < 5) awayLineup.add(evt.player_id);
					}
				}
			}
		}
	}

	return stints;
}

/**
 * Extract the provider's declared starting five by FIBA LiveStats team side.
 * A present roster with a non-five starter set is an explicit unusable lineup source;
 * callers must not silently rebuild starters from later box minutes or first actors.
 * @param {Object|null} payload - Raw FIBA LiveStats payload.
 * @returns {{home: string[], away: string[]}|null}
 */
function getFibaStartingLineups(payload) {
	const teams = payload?.data?.tm;
	if (!teams || typeof teams !== 'object') return null;
	const homeRoster = teams['1']?.pl;
	const awayRoster = teams['2']?.pl;
	const hasProviderRoster = (homeRoster && Object.keys(homeRoster).length > 0) || (awayRoster && Object.keys(awayRoster).length > 0);
	if (!hasProviderRoster) return null;
	const starterNames = (roster) => Object.values(roster || {})
		.filter((player) => Number(player?.starter) === 1)
		.map((player) => normalizeFibaActorName(String(player?.name || player?.scoreboardName || '').trim()))
		.filter(Boolean);
	return { home: starterNames(homeRoster), away: starterNames(awayRoster) };
}

/**
 * @description Indexes the FIBA LiveStats shot chart by side and action number.
 * The 2027 feed carries coordinates in `data.tm[side].shot`, while the PBP rows
 * carry only an action number. A missing chart row stays missing; no coordinate
 * is inferred from an event's type or from another shot.
 * @param {Object} payload - Raw FIBA LiveStats payload.
 * @returns {Map<string, {x: number, y: number}>}
 */
function buildFibaShotIndex(payload) {
	const index = new Map();
	const teams = payload?.data?.tm;
	if (!teams || typeof teams !== 'object') return index;
	for (const side of ['1', '2']) {
		const shots = teams[side]?.shot;
		if (!Array.isArray(shots)) continue;
		for (const shot of shots) {
			const actionNumber = Number(shot?.actionNumber);
			const x = Number(shot?.x);
			const y = Number(shot?.y);
			if (!Number.isFinite(actionNumber) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
			index.set(`${side}:${actionNumber}`, { x, y });
		}
	}
	return index;
}

/**
 * @description Transforms raw BNXT play-by-play payload into standardized event rows and stint intervals.
 * @param {string} gameId - Game identifier
 * @param {Object} rawPayload - Raw BNXT play-by-play payload object
 * @param {{homeTeamId: string|number, awayTeamId: string|number}|null} [canonicalTeams] - Canonical sides.
 * @param {((teamId: string|number, alias: string) => string|null)|null} [resolvePlayer] - Alias to roster id.
 * @returns {{ events: Object[], stints: Object[] }}
 */
export function transformBnxtPbp(gameId, rawPayload, canonicalTeams = null, resolvePlayer = null) {
	if (!rawPayload) return { events: [], stints: [] };
	// Period score summaries are not play-by-play. Keep their raw payload archived,
	// but don't manufacture event rows or lineup stints from quarter totals.
	if (rawPayload.source === 'period_scores') return { events: [], stints: [] };

	const cleanGameId = String(gameId || '').trim();
	const seasonYear = rawPayload.seasonYear || '2024';
	const competitionId = rawPayload.competitionId || `BNXT${seasonYear}`;
	const fibaShotIndex = rawPayload.source === 'fiba_livestats'
		? buildFibaShotIndex(rawPayload)
		: new Map();

	let rawActions = [];

	if (rawPayload.source === 'bnxt_league') {
		rawActions = mapBnxtLeagueActions(rawPayload, canonicalTeams);
	} else if (rawPayload.source === 'fiba_livestats' || (rawPayload.data && rawPayload.data.pbp) || (rawPayload.pbp && Array.isArray(rawPayload.pbp))) {
		rawActions = rawPayload.data?.pbp || rawPayload.pbp || [];
	} else if (Array.isArray(rawPayload.actions)) {
		rawActions = rawPayload.actions;
	} else if (Array.isArray(rawPayload.events)) {
		rawActions = rawPayload.events;
	}

	if (!Array.isArray(rawActions)) {
		return { events: [], stints: [] };
	}

	// Provider action numbers are generally chronological, but late corrections can be
	// appended after a period-end row with an earlier game clock. Use period and remaining
	// clock as the primary order; retain action number for same-clock provider sequence.
	const actions = rawActions.slice().sort((a, b) => {
		const pA = bnxtActionPeriod(a);
		const pB = bnxtActionPeriod(b);
		if (pA !== pB) return pA - pB;

		const clockA = parseBnxtClock(a.gameTime || a.gt || a.clock || a.time);
		const clockB = parseBnxtClock(b.gameTime || b.gt || b.clock || b.time);
		if (clockA !== clockB) return clockB - clockA;
		const sequenceA = Number(a.actionNumber ?? a.id ?? 0);
		const sequenceB = Number(b.actionNumber ?? b.id ?? 0);
		return Number.isFinite(sequenceA) && Number.isFinite(sequenceB) ? sequenceA - sequenceB : 0;
	});

	const events = [];
	let runningHomeScore = 0;
	let runningAwayScore = 0;

	for (let i = 0; i < actions.length; i++) {
		const action = actions[i];

		const period = bnxtActionPeriod(action);
		const rawClock = action.gameTime || action.gt || action.clock || action.time || "10:00";
		let clockStr = String(rawClock);
		if (clockStr.startsWith("00:") && clockStr.split(':').length === 3) {
			clockStr = clockStr.substring(3);
		}

		const secondsRemaining = parseBnxtClock(rawClock);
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

		const eventType = normalizeBnxtAction(actionType, isSuccess, subType, desc);
		const isScoring = ['2FGM', '3FGM', 'FTM'].includes(eventType) ? 1 : 0;

		let teamId = action.teamId ? String(action.teamId) : (action.tno ? String(action.tno) : null);
		if (rawPayload.source === 'fiba_livestats' && canonicalTeams) {
			// FIBA team numbers are payload-local (1/2), not canonical home/away.
			// Derive the mapping from provider team names against the catalog when possible;
			// if unavailable, retain the prior 1=home/2=away convention explicitly.
			const teamOne = String(rawPayload.data?.tm?.['1']?.name || '').trim().toLowerCase();
			const teamTwo = String(rawPayload.data?.tm?.['2']?.name || '').trim().toLowerCase();
			const homeName = String(canonicalTeams.homeTeamName || '').trim().toLowerCase();
			const awayName = String(canonicalTeams.awayTeamName || '').trim().toLowerCase();
			const teamOneIsHome = homeName
				? (teamOne === homeName || homeName.includes(teamOne) || teamOne.includes(homeName))
				: awayName ? !(teamTwo === awayName || awayName.includes(teamTwo) || teamTwo.includes(awayName)) : true;
			if (teamId === '1') teamId = String(teamOneIsHome ? canonicalTeams.homeTeamId : canonicalTeams.awayTeamId);
			else if (teamId === '2') teamId = String(teamOneIsHome ? canonicalTeams.awayTeamId : canonicalTeams.homeTeamId);
		}
		let playerId = action.playerId ? String(action.playerId) : (action.player ? String(action.player) : (action.personId ? String(action.personId) : null));
		let secondaryPlayerId = action.secondaryPlayerId ? String(action.secondaryPlayerId) : (action.assistPlayer ? String(action.assistPlayer) : null);
		if (rawPayload.source === 'fiba_livestats' || rawPayload.source === 'bnxt_league') {
			playerId = normalizeFibaActorName(playerId);
			secondaryPlayerId = normalizeFibaActorName(secondaryPlayerId);
		}

		const actionId = action.actionNumber || action.id || i;
		const shotSide = action.tno !== undefined && action.tno !== null
			? String(action.tno)
			: (action.teamId !== undefined && action.teamId !== null ? String(action.teamId) : null);
		const shotCoordinate = shotSide && action.actionNumber !== undefined && action.actionNumber !== null
			? fibaShotIndex.get(`${shotSide}:${Number(action.actionNumber)}`)
			: null;

		events.push({
			event_id: `${competitionId}_${cleanGameId}_bnxt_pbp_${actionId}_${i}`,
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
			loc_x: shotCoordinate?.x ?? action.coordinates?.x ?? action.loc_x ?? action.x ?? null,
			loc_y: shotCoordinate?.y ?? action.coordinates?.y ?? action.loc_y ?? action.y ?? null,
			shot_distance: action.shotDistance ?? action.distance ?? null,
			is_scoring_play: isScoring
		});
	}

	// The provider spells one player two ways inside a game, so the lineup
	// state machine runs on canonical roster ids when the box roster is supplied.
	if (typeof resolvePlayer === 'function') {
		for (const event of events) {
			if (event.player_id) {
				const canonical = resolvePlayer(event.team_id, event.player_id);
				if (canonical) event.player_id = canonical;
			}
			if (event.secondary_player_id) {
				const canonical = resolvePlayer(event.team_id, event.secondary_player_id);
				if (canonical) event.secondary_player_id = canonical;
			}
		}
	}

	let sourceStarters = null;
	if (rawPayload.source === 'fiba_livestats') {
		sourceStarters = getFibaStartingLineups(rawPayload) || { home: [], away: [] };
	} else if (rawPayload.source === 'bnxt_league') {
		const starters = bnxtLeagueStartingLineups(rawPayload);
		sourceStarters = starters
			? {
				home: starters.home.map(normalizeFibaActorName),
				away: starters.away.map(normalizeFibaActorName)
			}
			: { home: [], away: [] };
	}
	// Event actors are canonical roster ids after resolvePlayer, so the
	// starters must use the same id space or no substitution can change the
	// lineup. A side that cannot be fully resolved is not a usable five.
	if (sourceStarters && typeof resolvePlayer === 'function' && canonicalTeams) {
		const resolveSide = (names, teamId) => {
			const ids = names.map((name) => resolvePlayer(teamId, name));
			return ids.length === 5 && new Set(ids).size === 5 && ids.every(Boolean) ? ids : [];
		};
		sourceStarters = {
			home: resolveSide(sourceStarters.home, canonicalTeams.homeTeamId),
			away: resolveSide(sourceStarters.away, canonicalTeams.awayTeamId)
		};
	}
	const stints = buildStintsFromEvents(cleanGameId, competitionId, events, canonicalTeams, sourceStarters);

	return { events, stints };
}
