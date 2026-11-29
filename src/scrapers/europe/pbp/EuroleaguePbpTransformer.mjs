/**
 * @description FIBA Rules: Periods 1-4 are 10 minutes (600 seconds); Overtime (Period 5+) is 5 minutes (300 seconds).
 * Calculates total regulation/OT clock in seconds remaining.
 * @param {number} period - Quarter or OT period (1-based)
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
 * @description Parses EuroLeague clock strings (e.g. "08:45") or minute markers into period seconds remaining.
 * @param {string|number} minuteStr - Minute marker
 * @param {string} rawClock - Standard clock string ("MM:SS")
 * @returns {number}
 */
export function parseEuroClock(minuteStr, rawClock) {
	if (rawClock && typeof rawClock === 'string' && rawClock.includes(':')) {
		const [m, s] = rawClock.split(':').map(Number);
		if (!isNaN(m) && !isNaN(s)) {
			return (m * 60) + s;
		}
	}
	// Fallback estimation if raw clock is omitted
	const min = parseInt(String(minuteStr || '10'), 10);
	if (!isNaN(min)) {
		return Math.max(0, 600 - (min * 60));
	}
	return 0;
}

/**
 * @description Resolves provider period number from a European PBP event.
 * @param {Object} action - Raw provider event.
 * @returns {number} One-based period number.
 */
function getEuropeanRawPeriod(action) {
	return parseInt(action.PERIOD || action.period || 1, 10);
}

/**
 * @description Resolves a provider event clock, including blank-clock period markers.
 * @param {Object} action - Raw provider event.
 * @returns {number} Seconds remaining in the period.
 */
function getEuropeanRawClock(action) {
	const period = getEuropeanRawPeriod(action);
	const eventType = String(action.PLAYTYPE || action.ID_ACTION || action.event_type || '').toUpperCase();
	const description = String(action.PLAYINFO || action.COMMENT || action.description || '');
	if (['EP', 'EG', 'END_PERIOD', 'END_GAME'].includes(eventType) || /^end (period|game)/i.test(description)) return 0;
	if (['BP', 'BEGIN_PERIOD'].includes(eventType) || /^begin period/i.test(description)) return period > 4 ? 300 : 600;
	const clock = String(action.MARKERTIME || action.CLOCK || action.clock || '').trim();
	return parseEuroClock(action.MINUTE, clock || (period > 4 ? '05:00' : '10:00'));
}

/**
 * @description Formats normalized seconds remaining as a `MM:SS` clock.
 * @param {number} secondsRemaining - Seconds left in the period.
 * @returns {string} Zero-padded period clock.
 */
function formatEuropeanClock(secondsRemaining) {
	const safeSeconds = Math.max(0, Math.trunc(secondsRemaining));
	return `${String(Math.floor(safeSeconds / 60)).padStart(2, '0')}:${String(safeSeconds % 60).padStart(2, '0')}`;
}

/**
 * @description Lineup State Machine for EuroLeague PBP events.
 * Partitions period events into 5-on-5 stint intervals.
 * @param {string} gameId
 * @param {string} seasonCode
 * @param {Object[]} events
 * @returns {Object[]}
 */
function buildStintsFromEvents(gameId, seasonCode, events, expectedHomeId = null, expectedAwayId = null) {
	const stints = [];

	// Canonical game participants take precedence over provider first-seen event order.
	let homeTeamId = expectedHomeId;
	let awayTeamId = expectedAwayId;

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

	// Group events by period
	const periodMap = new Map();
	for (const evt of events) {
		if (!periodMap.has(evt.period)) {
			periodMap.set(evt.period, []);
		}
		periodMap.get(evt.period).push(evt);
	}

	// Period breaks do not reset the on-court five. Preserve state and let any
	// provider substitutions at the new period's opening clock update it.
	let homeLineup = new Set();
	let awayLineup = new Set();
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

			// Check offensive rebound markers before generic FGM substrings: the
			// provider's O2FGM/O3FGM tokens otherwise look like made shots.
			if (['O', 'O3FGM', 'O2FGM', 'OFFENSE_REBOUND', 'OREB'].includes(typeUpper)) {
				stintOreb++;
			} else if (['FTM', 'FTA', 'FT'].includes(typeUpper)) {
				stintFta++;
			} else if (['2FGM', '2FGA', '3FGM', '3FGA', 'FGM', 'FGA'].includes(typeUpper)) {
				stintFga++;
			} else if (['TO', 'TURNOVER'].includes(typeUpper)) {
				stintTov++;
			}

			// The EuroLeague/EuroCup feed emits substitutions as separate OUT/IN
			// play types; `sub_type` is often the unrelated provider TYPE code.
			const subTypeUpper = String(evt.sub_type || '').toUpperCase();
			const isSub = ['SUB', 'IN', 'OUT'].includes(typeUpper) || ['IN', 'OUT'].includes(subTypeUpper);
			const subActionType = ['IN', 'OUT'].includes(typeUpper) ? typeUpper : subTypeUpper;

			if (isSub || i === pEvents.length - 1) {
				const durationSecs = Math.max(0, stintStartSecs - evt.seconds_remaining);

				// Keep two decimal places: rounding every short stint to tenths can
				// accumulate material error across a full game.
				const possEst = Math.max(0, Number((stintFga + (0.44 * stintFta) - stintOreb + stintTov).toFixed(2)));

				const stintHomePts = runningHomeScore - stintStartHomePts;
				const stintAwayPts = runningAwayScore - stintStartAwayPts;
				// Preserve same-clock scoring and possession events at period/game ends
				// for box reconciliation. Zero-duration rows are not impact exposure.
				if (durationSecs > 0 || stintHomePts !== 0 || stintAwayPts !== 0 || possEst > 0) {
					const homeArray = Array.from(homeLineup).sort();
					const awayArray = Array.from(awayLineup).sort();

					stints.push({
						stint_id: `${seasonCode}_${gameId}_stint_${period}_${stintIndex}`,
						game_id: String(gameId),
						competition_id: seasonCode,
						period: Number(period),
						start_clock: stintStartClock,
						end_clock: evt.clock,
						duration_seconds: durationSecs,
						home_lineup_hash: JSON.stringify(homeArray),
						away_lineup_hash: JSON.stringify(awayArray),
						home_pts: stintHomePts,
						away_pts: stintAwayPts,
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
			}

			if (evt.player_id) {
				const isHome = evt.team_id ? evt.team_id === homeTeamId : homeLineup.has(evt.player_id);
				const isAway = evt.team_id ? evt.team_id === awayTeamId : awayLineup.has(evt.player_id);

				if (isSub) {
					if (subActionType === 'OUT') {
						if (isHome) homeLineup.delete(evt.player_id);
						if (isAway) awayLineup.delete(evt.player_id);
						// Some source versions list the incoming player before the outgoing
						// player at the same clock. Pair those same-team IN events after
						// removing the outgoing player so the lineup remains five-on-five.
						for (let previousIndex = i - 1; previousIndex >= 0; previousIndex--) {
							const previous = pEvents[previousIndex];
							if (previous.period !== evt.period || previous.seconds_remaining !== evt.seconds_remaining) break;
							if (String(previous.event_type || '').toUpperCase() !== 'IN' || !previous.player_id) continue;
						if (previous.team_id && evt.team_id && previous.team_id !== evt.team_id) continue;
						if (isHome && homeLineup.size < 5) homeLineup.add(previous.player_id);
						else if (isAway && awayLineup.size < 5) awayLineup.add(previous.player_id);
					}
					} else {
						if (isHome && homeLineup.size < 5) homeLineup.add(evt.player_id);
						else if (isAway && awayLineup.size < 5) awayLineup.add(evt.player_id);
						else if (!isHome && !isAway) {
							if (homeLineup.size < 5) homeLineup.add(evt.player_id);
							else if (awayLineup.size < 5) awayLineup.add(evt.player_id);
						}
					}
					if (evt.secondary_player_id && subActionType === 'IN') {
						if (homeLineup.has(evt.secondary_player_id)) homeLineup.add(evt.player_id);
						else if (awayLineup.has(evt.secondary_player_id)) awayLineup.add(evt.player_id);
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
 * @description Main transformation function for EuroLeague / EuroCup raw PBP JSON payloads.
 * @param {string} gameCode
 * @param {Object} rawJson
 * @returns {{ events: Object[], stints: Object[] }}
 */
export function transformEuroleaguePbp(gameCode, rawJson, canonicalTeams = null) {
	if (!rawJson) return { events: [], stints: [] };

	let rawEvents = [];
	const pbpObj = rawJson.pbp || rawJson;

	if (pbpObj) {
		if (Array.isArray(pbpObj.Rows)) {
			rawEvents = pbpObj.Rows;
		} else if (Array.isArray(pbpObj)) {
			rawEvents = pbpObj;
		} else if (typeof pbpObj === 'object') {
			const quarterKeys = [
				{ key: 'FirstQuarter', period: 1 },
				{ key: 'SecondQuarter', period: 2 },
				{ key: 'ThirdQuarter', period: 3 },
				{ key: 'ForthQuarter', period: 4 },
				{ key: 'FourthQuarter', period: 4 },
				{ key: 'ExtraTime', period: 5 },
				{ key: 'ExtraTime1', period: 5 },
				{ key: 'ExtraTime2', period: 6 },
				{ key: 'ExtraTime3', period: 7 }
			];

			for (const { key, period } of quarterKeys) {
				const qEvents = pbpObj[key];
				if (Array.isArray(qEvents) && qEvents.length > 0) {
					for (const evt of qEvents) {
						if (evt && typeof evt === 'object') {
							if (evt.PERIOD === undefined && evt.period === undefined) {
								evt.PERIOD = period;
							}
							rawEvents.push(evt);
						}
					}
				}
			}
		}
	}

	if (rawEvents.length === 0 && Array.isArray(rawJson.Rows)) {
		rawEvents = rawJson.Rows;
	} else if (rawEvents.length === 0 && Array.isArray(rawJson)) {
		rawEvents = rawJson;
	}

	const seasonCode = rawJson.seasonCode || rawJson.competition_id || (String(gameCode).includes('U') ? 'U2024' : 'E2024');

	const pointsMap = new Map();
	if (rawJson.points && Array.isArray(rawJson.points.Rows)) {
		for (const pt of rawJson.points.Rows) {
			if (pt.NUM_ANOT !== undefined) {
				pointsMap.set(pt.NUM_ANOT, {
					x: pt.COORD_X ?? pt.x ?? null,
					y: pt.COORD_Y ?? pt.y ?? null,
					distance: pt.DISTANCE ?? pt.distance ?? null
				});
			}
		}
	}

	const events = [];
	let runningHomeScore = 0;
	let runningAwayScore = 0;
	const lastSecondsByPeriod = new Map();

	for (let i = 0; i < rawEvents.length; i++) {
		const action = rawEvents[i];

		const period = getEuropeanRawPeriod(action);
		const playType = action.PLAYTYPE || action.ID_ACTION || action.event_type || '';
		const description = String(action.PLAYINFO || action.COMMENT || action.description || '');
		const typeUpper = String(playType).toUpperCase();
		const isPeriodStart = ['BP', 'BEGIN_PERIOD'].includes(typeUpper) || /^begin period/i.test(description);
		const isPeriodEnd = ['EP', 'EG', 'END_PERIOD', 'END_GAME'].includes(typeUpper) || /^end (period|game)/i.test(description);
		const providerClock = String(action.MARKERTIME || action.CLOCK || action.clock || '').trim();
		let secondsRemaining = getEuropeanRawClock(action);
		const previousSeconds = lastSecondsByPeriod.get(period);
		if (previousSeconds !== undefined && secondsRemaining > previousSeconds) {
			// Keep provider score/action order authoritative while preventing a bad
			// clock correction from creating overlapping or overlong stint time.
			secondsRemaining = previousSeconds;
		}
		lastSecondsByPeriod.set(period, secondsRemaining);
		const clockRaw = formatEuropeanClock(secondsRemaining);
		const gameSecondsRemaining = calculateGameSecondsRemaining(period, secondsRemaining);

		if (action.POINTS_A !== undefined && action.POINTS_A !== null) runningHomeScore = parseInt(action.POINTS_A, 10);
		else if (action.home_score !== undefined && action.home_score !== null) runningHomeScore = parseInt(action.home_score, 10);

		if (action.POINTS_B !== undefined && action.POINTS_B !== null) runningAwayScore = parseInt(action.POINTS_B, 10);
		else if (action.away_score !== undefined && action.away_score !== null) runningAwayScore = parseInt(action.away_score, 10);

		const playNumber = action.NUMBEROFPLAY ?? action.playNumber ?? (i + 1);
		const shotCoords = pointsMap.get(playNumber) || {};
		const isScoring = ['2FGM', '3FGM', 'FTM', 'O2FGM', 'O3FGM', 'D2FGM', 'D3FGM'].includes(String(playType).toUpperCase()) || Number(action.POINTS || action.points || 0) > 0;

		const sourceTeamId = (action.TEAM && String(action.TEAM).trim()) || (action.CODETEAM && String(action.CODETEAM).trim()) || null;
		const pbpMeta = rawJson.pbp && typeof rawJson.pbp === 'object' ? rawJson.pbp : rawJson;
		const homeAliases = new Set([pbpMeta.TeamA, pbpMeta.CodeTeamA].filter(Boolean).map(String));
		const awayAliases = new Set([pbpMeta.TeamB, pbpMeta.CodeTeamB].filter(Boolean).map(String));
		const teamId = canonicalTeams && sourceTeamId
			? homeAliases.has(sourceTeamId) ? canonicalTeams.homeTeamId
				: awayAliases.has(sourceTeamId) ? canonicalTeams.awayTeamId : sourceTeamId
			: sourceTeamId;
		const sourcePlayerId = (action.PLAYER_ID && String(action.PLAYER_ID).trim()) || null;
		const sourcePlayerName = (action.PLAYER && String(action.PLAYER).trim()) || '';
		// The provider also places coach/team actor codes in PLAYER_ID (for example
		// CO_B on a coach foul). Keep those events but do not expose them as players.
		const playerId = sourcePlayerId && (sourcePlayerName || /^P\d+$/.test(sourcePlayerId))
			? sourcePlayerId
			: null;

		events.push({
			event_id: `${seasonCode}_${gameCode}_pbp_${playNumber}_${i}`,
			game_id: String(gameCode),
			competition_id: seasonCode,
			period,
			clock: String(clockRaw),
			seconds_remaining: secondsRemaining,
			game_seconds_remaining: gameSecondsRemaining,
			event_type: String(playType),
			sub_type: action.TYPE !== undefined && action.TYPE !== null ? String(action.TYPE) : null,
			team_id: teamId,
			player_id: playerId,
			secondary_player_id: action.PASSING_PLAYER_ID || action.BLOCK_PLAYER_ID || null,
			description,
			home_score: runningHomeScore,
			away_score: runningAwayScore,
			loc_x: (shotCoords.x !== null && shotCoords.x !== undefined) ? Number(shotCoords.x) : null,
			loc_y: (shotCoords.y !== null && shotCoords.y !== undefined) ? Number(shotCoords.y) : null,
			shot_distance: (shotCoords.distance !== null && shotCoords.distance !== undefined) ? Number(shotCoords.distance) : null,
			is_scoring_play: isScoring ? 1 : 0
		});
	}

	const stints = buildStintsFromEvents(gameCode, seasonCode, events, canonicalTeams?.homeTeamId || null, canonicalTeams?.awayTeamId || null);

	return { events, stints };
}
