/**
 * @description Clock converter utility for NBA (12-minute quarters = 720 seconds; OT = 300 seconds).
 * Converts ISO 8601 duration string (e.g., "PT11M42.00S") or standard clock string ("11:42") into total seconds remaining in period.
 * @param {string} clockStr - Clock string from event
 * @param {number} period - Quarter or OT period
 * @returns {number} - Seconds remaining in current period
 */
export function parseClockToSeconds(clockStr, period) {
	if (!clockStr) return 0;
	let min = 0;
	let sec = 0;

	if (typeof clockStr === 'string' && clockStr.startsWith('PT')) {
		// ISO 8601 duration format e.g. PT11M42.00S or PT11M42S
		const minMatch = clockStr.match(/PT(\d+)M/);
		const secMatch = clockStr.match(/M(\d+(?:\.\d+)?)S/) || clockStr.match(/PT(\d+(?:\.\d+)?)S/);
		if (minMatch) min = parseFloat(minMatch[1]);
		if (secMatch) sec = parseFloat(secMatch[1]);
	} else if (typeof clockStr === 'string' && clockStr.includes(':')) {
		const parts = clockStr.split(':').map(Number);
		min = parts[0] || 0;
		sec = parts[1] || 0;
	} else {
		sec = parseFloat(clockStr) || 0;
	}

	return Number((min * 60 + sec).toFixed(2));
}

/**
 * @description Calculates total game seconds remaining for NBA.
 * Regulation periods (1-4) are 12 minutes (720 seconds) each. Overtime (period 5+) is 5 minutes (300 seconds).
 * @param {number} period - Period / Quarter
 * @param {number} secondsInPeriod - Seconds remaining in current period
 * @returns {number} Total regulation/game seconds remaining
 */
export function calculateGameSecondsRemaining(period, secondsInPeriod) {
	const safePeriod = Number(period) || 1;
	const safeSecs = Number(secondsInPeriod) || 0;

	if (safePeriod <= 4) {
		return Number(((4 - safePeriod) * 720 + safeSecs).toFixed(2));
	}
	return Number(safeSecs.toFixed(2));
}

/**
 * @description Helper to format seconds back to MM:SS string
 * @param {number} totalSeconds
 * @returns {string}
 */
function formatSecondsToClock(totalSeconds) {
	const mins = Math.floor(totalSeconds / 60);
	const secs = Math.floor(totalSeconds % 60);
	return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/** @param {unknown} value @returns {string} */
function normalizePlayerAlias(value) {
	return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Resolve CDN substitution text only against a unique same-team roster identity. */
function resolveSubstitutionPlayers(events, lineupContext) {
	const rosterByTeam = lineupContext?.rosterByTeam;
	if (!rosterByTeam || typeof rosterByTeam !== 'object') return;
	const aliasesByTeam = new Map();
	for (const [teamId, players] of Object.entries(rosterByTeam)) {
		const aliasMap = new Map();
		for (const player of players || []) {
			const id = String(player.player_id ?? player.id ?? '');
			const name = String(player.player_name ?? player.name ?? '').trim();
			if (!id || !name) continue;
			const parts = name.split(/[\s,]+/).filter(Boolean);
			const aliases = new Set([normalizePlayerAlias(name)]);
			if (name.includes(',')) aliases.add(normalizePlayerAlias(name.split(',')[0]));
			if (parts.length) aliases.add(normalizePlayerAlias(parts.at(-1)));
			if (parts.length > 1) aliases.add(normalizePlayerAlias(parts.slice(-2).join(' ')));
			if (parts.length > 1) aliases.add(normalizePlayerAlias(`${parts[0][0]}${parts.at(-1)}`));
			// The provider sometimes writes the part of the name it displays, not the
			// surname: "SUB: Hansen FOR Clingan" names Hansen Yang. Any full name part
			// is a candidate, but resolution still requires a unique same-team match,
			// so a shared token (two Johnsons) stays unresolved rather than guessed.
			for (const part of parts) {
				if (normalizePlayerAlias(part).length >= 3) aliases.add(normalizePlayerAlias(part));
			}
			for (const alias of aliases) {
				if (!alias) continue;
				if (!aliasMap.has(alias)) aliasMap.set(alias, new Set());
				aliasMap.get(alias).add(id);
			}
		}
		aliasesByTeam.set(String(teamId), aliasMap);
	}
	for (const event of events) {
		if (event.event_type !== 8 || event.secondary_player_id || ['in', 'out'].includes(String(event.sub_type || '').toLowerCase())) continue;
		const match = String(event.description || '').match(/\bSUB(?:STITUTION)?\s*:\s*(.+?)\s+FOR\s+(.+)$/i);
		if (!match) continue;
		const aliasMap = aliasesByTeam.get(String(event.team_id ?? ''));
		const candidates = aliasMap?.get(normalizePlayerAlias(match[1]));
		if (candidates?.size === 1) event.secondary_player_id = [...candidates][0];
	}
}

/**
 * @description Normalizes raw action object from CDN JSON or Stats API rowSet into flat event structure.
 * @param {string} gameId
 * @param {Object|Array} action
 * @param {number} index
 * @param {Record<string, number>} [headerMap] - Optional map if action is Stats API array row
 * @returns {Object}
 */
function parseRawAction(gameId, action, index, headerMap = null, competitionId = null, sourceProvider = 'unknown') {
	let actionNumber, sourceActionId, period, clock, eventType, subType, teamId, playerId, secondaryPlayerId;
	let description, homeScore, awayScore, locX, locY, shotDistance, shotValue, shotResult, assistPlayerId, isScoringPlay;
	let possessionTeamId = null;

	if (Array.isArray(action) && headerMap) {
		// Stats API rowSet array with case-insensitive header lookup
		actionNumber = action[headerMap['EVENTNUM']] ?? action[headerMap['ACTIONID']] ?? action[headerMap['EVENT_NUM']];
		sourceActionId = action[headerMap['ACTIONID']] ?? action[headerMap['EVENTNUM']] ?? action[headerMap['EVENT_NUM']] ?? null;
		period = action[headerMap['PERIOD']] ?? action[headerMap['PERIODNUM']];
		clock = action[headerMap['PCTIMESTRING']] ?? action[headerMap['CLOCK']] ?? action[headerMap['TIME_REMAINING']];
		eventType = action[headerMap['EVENTMSGTYPE']] ?? action[headerMap['EVENTTYPE']] ?? action[headerMap['ACTIONTYPE']];
		subType = action[headerMap['EVENTMSGACTIONTYPE']] ?? action[headerMap['SUBTYPE']] ?? action[headerMap['ACTIONSUBTYPE']];

		const rawTeamId = action[headerMap['PLAYER1_TEAM_ID']] ?? action[headerMap['TEAM_ID']] ?? action[headerMap['TEAMID']];
		teamId = (rawTeamId !== null && rawTeamId !== undefined) ? String(rawTeamId) : null;

		const rawPlayerId = action[headerMap['PLAYER1_ID']] ?? action[headerMap['PERSON_ID']] ?? action[headerMap['PLAYERID']] ?? action[headerMap['PERSONID']];
		playerId = (rawPlayerId !== null && rawPlayerId !== undefined) ? String(rawPlayerId) : null;

		const rawSecondaryPlayerId = action[headerMap['PLAYER2_ID']] ?? action[headerMap['PERSON2_ID']] ?? action[headerMap['ASSIST_PLAYER_ID']] ?? action[headerMap['BLOCK_PLAYER_ID']];
		secondaryPlayerId = (rawSecondaryPlayerId !== null && rawSecondaryPlayerId !== undefined) ? String(rawSecondaryPlayerId) : null;

		const homeDesc = action[headerMap['HOMEDESCRIPTION']] || action[headerMap['HOMEDESC']] || '';
		const neutralDesc = action[headerMap['NEUTRALDESCRIPTION']] || action[headerMap['NEUTRALDESC']] || '';
		const visitorDesc = action[headerMap['VISITORDESCRIPTION']] || action[headerMap['VISITORDESC']] || '';
		description = [homeDesc, neutralDesc, visitorDesc].filter(Boolean).join(' | ');

		const scoreStr = action[headerMap['SCORE']];
		if (scoreStr && typeof scoreStr === 'string' && scoreStr.includes('-')) {
			const parts = scoreStr.split('-').map(s => parseInt(s.trim(), 10));
			awayScore = isNaN(parts[0]) ? 0 : parts[0];
			homeScore = isNaN(parts[1]) ? 0 : parts[1];
		} else {
			homeScore = parseInt(action[headerMap['SCOREHOME']] ?? action[headerMap['HOME_SCORE']] ?? 0, 10);
			awayScore = parseInt(action[headerMap['SCOREAWAY']] ?? action[headerMap['VISITOR_SCORE']] ?? action[headerMap['AWAY_SCORE']] ?? 0, 10);
		}

		locX = action[headerMap['LOCX']] ?? action[headerMap['LOC_X']] ?? action[headerMap['XLEGACY']] ?? null;
		locY = action[headerMap['LOCY']] ?? action[headerMap['LOC_Y']] ?? action[headerMap['YLEGACY']] ?? null;
		shotDistance = action[headerMap['SHOT_DISTANCE']] ?? action[headerMap['SHOTDISTANCE']] ?? null;
		shotValue = action[headerMap['SHOT_VALUE']] ?? action[headerMap['SHOTVALUE']] ?? null;
		shotResult = action[headerMap['SHOT_RESULT']] ?? action[headerMap['SHOTRESULT']] ?? null;
		assistPlayerId = action[headerMap['ASSIST_PLAYER_ID']] ?? action[headerMap['ASSISTPERSONID']] ?? null;
		isScoringPlay = (eventType === 1 || (eventType === 3 && scoreStr)) ? 1 : 0;
	} else if (action && typeof action === 'object') {
		// CDN Live / Stats API JSON object
		actionNumber = action.actionNumber ?? action.actionId ?? action.eventNum ?? action.eventId ?? action.event_num ?? (index + 1);
		sourceActionId = action.actionId ?? action.eventId ?? action.eventNum ?? action.event_num ?? action.actionNumber ?? null;
		period = action.period ?? action.periodNumber ?? action.quarter ?? 1;

		const rawClock = action.clock ?? action.pcTimeString ?? action.timeRemaining ?? action.time_remaining ?? "12:00";
		if (typeof rawClock === 'string' && rawClock.startsWith('PT')) {
			const secs = parseClockToSeconds(rawClock, period);
			clock = formatSecondsToClock(secs);
		} else {
			clock = String(rawClock);
		}

		let rawEvtType = action.actionType ?? action.eventMsgType ?? action.eventType ?? action.type ?? action.event_type;

		// Handle string actionType values
		if (typeof rawEvtType === 'string') {
			const lowerType = rawEvtType.toLowerCase().trim();
			if (lowerType === 'made shot' || lowerType === '2pt' || lowerType === '3pt' || lowerType === 'shot' || lowerType === 'field goal') {
				eventType = (action.shotResult === 'missed' || action.isFieldGoal === 0) ? 2 : 1;
			} else if (lowerType === 'missed shot') {
				eventType = 2;
			} else if (lowerType.includes('free throw') || lowerType === 'freethrow' || lowerType === 'ft') {
				eventType = 3;
			} else if (lowerType.includes('rebound')) {
				eventType = 4;
			} else if (lowerType.includes('turnover')) {
				eventType = 5;
			} else if (lowerType.includes('foul')) {
				eventType = 6;
			} else if (lowerType.includes('violation')) {
				eventType = 7;
			} else if (lowerType.includes('sub') || lowerType.includes('substitution')) {
				eventType = 8;
			} else if (lowerType.includes('timeout')) {
				eventType = 9;
			} else if (lowerType.includes('jump ball')) {
				eventType = 10;
			} else if (lowerType === 'period' || lowerType.includes('period start') || lowerType.includes('quarter start')) {
				eventType = (action.subType === 'end' || action.description?.toLowerCase().includes('end')) ? 13 : 12;
			} else {
				eventType = 0;
			}
		} else {
			eventType = rawEvtType;
		}

		subType = action.subType ?? action.actionSubtype ?? action.eventMsgActionType ?? action.sub_type ?? null;

		const rawTeamId = action.teamId ?? action.team_id ?? action.player1TeamId ?? action.player1_team_id;
		teamId = (rawTeamId !== null && rawTeamId !== undefined) ? String(rawTeamId) : null;

		const rawPlayerId = action.personId ?? action.playerId ?? action.player_id ?? action.person1Id ?? action.player1Id ?? action.player1_id;
		playerId = (rawPlayerId !== null && rawPlayerId !== undefined) ? String(rawPlayerId) : null;

		const rawSecondaryPlayerId = action.assistPersonId || action.blockPersonId || action.foulPersonId || action.foulDrawnPersonId || action.person2Id || action.player2Id || action.secondaryPlayerId || action.player2_id || null;
		secondaryPlayerId = (rawSecondaryPlayerId !== null && rawSecondaryPlayerId !== undefined) ? String(rawSecondaryPlayerId) : null;

		description = action.description || action.desc || action.homeDescription || action.visitorDescription || action.neutralDescription || '';

		const scoreStr = action.score || action.scoreString;
		if (scoreStr && typeof scoreStr === 'string' && scoreStr.includes('-')) {
			const parts = scoreStr.split('-').map(s => parseInt(s.trim(), 10));
			awayScore = isNaN(parts[0]) ? 0 : parts[0];
			homeScore = isNaN(parts[1]) ? 0 : parts[1];
		} else {
			homeScore = action.scoreHome ?? action.homeScore ?? action.score_home ?? 0;
			awayScore = action.scoreAway ?? action.awayScore ?? action.score_away ?? action.scoreVisitor ?? 0;
			homeScore = parseInt(homeScore, 10);
			awayScore = parseInt(awayScore, 10);
		}

		locX = action.xLegacy ?? action.x ?? action.locX ?? action.loc_x ?? null;
		locY = action.yLegacy ?? action.y ?? action.locY ?? action.loc_y ?? null;
		shotDistance = action.shotDistance ?? action.shot_distance ?? null;
		shotValue = action.shotValue ?? action.shot_value ?? null;
		shotResult = action.shotResult ?? action.shot_result ?? null;
		assistPlayerId = action.assistPersonId ?? action.assistPlayerId ?? action.assist_player_id ?? null;

		// The newer live feed states which team holds the ball on every action.
		// It is the provider's own possession marker, not a count derived from
		// shot outcomes; zero marks a period boundary. The older feed does not
		// carry the field, so those rows keep a null marker.
		const rawPossession = action.possession ?? action.possessionTeamId ?? action.possession_team_id ?? null;
		const parsedPossession = Number(rawPossession);
		possessionTeamId = rawPossession === null || rawPossession === undefined || !Number.isFinite(parsedPossession) || parsedPossession === 0
			? null
			: String(rawPossession);

		isScoringPlay = (action.isFieldGoal === 1 || action.shotResult === 'made' || eventType === 1 || (eventType === 3 && action.shotResult === 'made')) ? 1 : 0;
	} else {
		actionNumber = index + 1;
		sourceActionId = null;
		period = 1;
		clock = "12:00";
		eventType = 0;
		subType = null;
		teamId = null;
		playerId = null;
		secondaryPlayerId = null;
		description = '';
		homeScore = 0;
		awayScore = 0;
		locX = null;
		locY = null;
		shotDistance = null;
		shotValue = null;
		shotResult = null;
		assistPlayerId = null;
		isScoringPlay = 0;
	}

	const parsedEventType = Number(eventType);
	let safeEventType = (!isNaN(parsedEventType) && eventType !== null && eventType !== undefined) ? parsedEventType : 0;
	// NBA feeds can label both made and missed field-goal actions as type 1.
	// The description is the result signal for those rows; normalize misses to
	// the schema's canonical event type 2 before stint or feature processing.
	if (safeEventType === 1 && /^\s*MISS\b/i.test(String(description || ''))) {
		safeEventType = 2;
	}
	if (safeEventType === 8) {
		const substitutionRole = String(description || '').match(/^\s*SUB\s+(in|out)\s*:/i);
		if (substitutionRole) subType = substitutionRole[1].toLowerCase();
	}

	const parsedPeriod = Number(period);
	const safePeriod = (!isNaN(parsedPeriod) && period !== null && period !== undefined) ? parsedPeriod : 1;

	const parsedSubType = Number(subType);
	const safeSubType = ['in', 'out'].includes(String(subType || '').toLowerCase())
		? String(subType).toLowerCase()
		: (!isNaN(parsedSubType) && subType !== null && subType !== undefined) ? parsedSubType : null;
	const parsedShotValue = Number(shotValue);
	const safeShotValue = shotValue !== null && shotValue !== undefined && shotValue !== '' && Number.isFinite(parsedShotValue)
		? parsedShotValue
		: null;
	const assistNameMatch = String(description || '').match(/\(([^()]*)\s+\d+\s+AST\)/i);
	const explicitAssistId = assistPlayerId !== null && assistPlayerId !== undefined && assistPlayerId !== ''
		? String(assistPlayerId)
		: (assistNameMatch && secondaryPlayerId !== null ? String(secondaryPlayerId) : null);
	const assistPlayerName = assistNameMatch ? assistNameMatch[1].trim() : null;

	const secsRemaining = parseClockToSeconds(clock, safePeriod);
	const gameSecsRemaining = calculateGameSecondsRemaining(safePeriod, secsRemaining);

	return {
		event_id: `${gameId}_${actionNumber ?? (index + 1)}_${index}`,
		source_action_id: sourceActionId === null || sourceActionId === undefined ? null : String(sourceActionId),
		source_provider: String(sourceProvider || 'unknown'),
		transform_version: 'nba-pbp-v2',
		game_id: String(gameId),
		competition_id: competitionId ? String(competitionId) : null,
		period: safePeriod,
		clock: String(clock || "00:00"),
		seconds_remaining: isNaN(secsRemaining) ? 0 : secsRemaining,
		game_seconds_remaining: isNaN(gameSecsRemaining) ? 0 : gameSecsRemaining,
		event_type: safeEventType,
		sub_type: safeSubType,
		team_id: teamId,
		player_id: playerId,
		secondary_player_id: secondaryPlayerId,
		description: String(description || ''),
		home_score: isNaN(Number(homeScore)) ? 0 : Number(homeScore),
		away_score: isNaN(Number(awayScore)) ? 0 : Number(awayScore),
		loc_x: (locX !== null && locX !== undefined && !isNaN(Number(locX))) ? Number(locX) : null,
		loc_y: (locY !== null && locY !== undefined && !isNaN(Number(locY))) ? Number(locY) : null,
		shot_distance: (shotDistance !== null && shotDistance !== undefined && !isNaN(Number(shotDistance))) ? Number(shotDistance) : null,
		shot_value: safeShotValue,
		shot_result: shotResult === null || shotResult === undefined || shotResult === '' ? null : String(shotResult),
		assist_player_id: explicitAssistId,
		assist_player_name: assistPlayerName,
		possession_team_id: possessionTeamId,
		is_scoring_play: safeEventType === 2 ? 0 : (isScoringPlay ? 1 : 0)
	};
}

/**
 * @description Lineup State Machine: processes actions chronologically to partition NBA game into 5-on-5 stints.
 * @param {string} gameId
 * @param {Object[]} events - Cleaned event records sorted by period & time
 * @returns {Object[]} - Array of derived stint records
 */
function buildStintsFromEvents(gameId, events, competitionId = null, initialLineups = null) {
	const stints = [];
	const hasStartingFive = Array.isArray(initialLineups?.home) && initialLineups.home.length === 5
		&& Array.isArray(initialLineups?.away) && initialLineups.away.length === 5
		&& new Set(initialLineups.home).size === 5 && new Set(initialLineups.away).size === 5;
	let activeHomeLineup = new Set(hasStartingFive ? initialLineups.home.map(String) : []);
	let activeAwayLineup = new Set(hasStartingFive ? initialLineups.away.map(String) : []);
	let lineupStateTrusted = hasStartingFive;
	const homeTeamId = String(initialLineups?.homeTeamId ?? '');
	const awayTeamId = String(initialLineups?.awayTeamId ?? '');
	const rosterByTeam = initialLineups?.rosterByTeam || {};
	const playerReboundTotals = new Map();
	const rosterIds = (players) => new Set((Array.isArray(players) ? players : []).map((player) => String(player.player_id ?? player.id ?? '')).filter(Boolean));
	const homeRoster = rosterIds(rosterByTeam[homeTeamId]);
	const awayRoster = rosterIds(rosterByTeam[awayTeamId]);

	// Group events by period
	const periodMap = new Map();
	for (const evt of events) {
		if (!periodMap.has(evt.period)) {
			periodMap.set(evt.period, []);
		}
		periodMap.get(evt.period).push(evt);
	}

	// The provider's marker is usable only when every live action carries it.
	// A game with a gap would otherwise mix a measured count and a guessed one
	// under the same label. Period boundaries carry no holding team.
	const possessionMeasured = events.length > 0 && events.every((evt) =>
		[0, 12, 13].includes(Number(evt.event_type)) || Boolean(evt.possession_team_id));
	// A possession is the run of actions sharing one holding team; a stint
	// counts the possessions that end inside it, because the ending action
	// carries the points (a made shot, turnover or rebounding turnover).
	const possessionSegments = new Map();
	for (const [period, pEvents] of periodMap.entries()) {
		const segments = [];
		let segmentStart = -1;
		let segmentTeam = null;
		pEvents.forEach((evt, index) => {
			const marker = evt.possession_team_id || null;
			if (!marker) return;
			if (segmentTeam === null) {
				segmentTeam = marker;
				segmentStart = index;
			} else if (marker !== segmentTeam) {
				segments.push({ start: segmentStart, end: index - 1 });
				segmentTeam = marker;
				segmentStart = index;
			}
		});
		if (segmentTeam !== null) segments.push({ start: segmentStart, end: pEvents.length - 1 });
		possessionSegments.set(period, segments);
	}

	for (const [period, pEvents] of periodMap.entries()) {
		const periodStartLineups = initialLineups?.lineupsByPeriod?.[String(period)];
		if (periodStartLineups !== undefined) {
			const home = Array.isArray(periodStartLineups?.home) ? periodStartLineups.home.map(String) : [];
			const away = Array.isArray(periodStartLineups?.away) ? periodStartLineups.away.map(String) : [];
			const validHome = home.length === 5 && new Set(home).size === 5 && (homeRoster.size === 0 || home.every((id) => homeRoster.has(id)));
			const validAway = away.length === 5 && new Set(away).size === 5 && (awayRoster.size === 0 || away.every((id) => awayRoster.has(id)));
			if (validHome && validAway) {
				activeHomeLineup = new Set(home);
				activeAwayLineup = new Set(away);
				lineupStateTrusted = true;
			} else {
				activeHomeLineup = new Set();
				activeAwayLineup = new Set();
				lineupStateTrusted = false;
			}
		}
		let stintIndex = 1;
		let homeLineup = new Set(activeHomeLineup);
		let awayLineup = new Set(activeAwayLineup);

		let stintStartIndex = 0;
		let stintStartClock = pEvents[0]?.clock || (period <= 4 ? "12:00" : "05:00");
		let stintStartSecs = pEvents[0]?.seconds_remaining ?? (period <= 4 ? 720 : 300);
		let stintStartHomePts = pEvents[0]?.home_score || 0;
		let stintStartAwayPts = pEvents[0]?.away_score || 0;
		let stintFga = 0;
		let stintFta = 0;
		let stintOreb = 0;
		let stintTov = 0;
		let previousEventWasSubAtSameClock = false;
		let previousEventSecondsRemaining = null;

		let runningHomeScore = stintStartHomePts;
		let runningAwayScore = stintStartAwayPts;

		for (let i = 0; i < pEvents.length; i++) {
			const evt = pEvents[i];
			const isSub = evt.event_type === 8;
			const isPeriodEnd = evt.event_type === 13;
			const isGameEnd = evt.event_type === 0 && /^game end$/i.test(String(evt.description || '').trim());
			const continuesSameClockSub = isSub && previousEventWasSubAtSameClock
				&& Number(previousEventSecondsRemaining) === Number(evt.seconds_remaining);
			let reboundSubtype = evt.sub_type;
			if (Number(evt.event_type) === 4 && evt.player_id != null) {
				const counters = String(evt.description || '').match(/Off:(\d+)\s+Def:(\d+)/i);
				if (counters) {
					const playerId = String(evt.player_id);
					const current = { offensive: Number(counters[1]), defensive: Number(counters[2]) };
					const previous = playerReboundTotals.get(playerId);
					if (reboundSubtype == null || reboundSubtype === '') {
						if (previous && current.offensive - previous.offensive === 1 && current.defensive === previous.defensive) {
							reboundSubtype = 1;
						} else if (previous && current.defensive - previous.defensive === 1 && current.offensive === previous.offensive) {
							reboundSubtype = 0;
						} else if (!previous && current.offensive === 1 && current.defensive === 0) {
							reboundSubtype = 1;
						} else if (!previous && current.defensive === 1 && current.offensive === 0) {
							reboundSubtype = 0;
						}
					}
					playerReboundTotals.set(playerId, current);
				}
			}

			// A rostered player cannot score, rebound, shoot a free throw, or turn the ball over
			// while absent from the reconstructed five. This is evidence that the source omitted
			// a lineup transition; stop treating this game's subsequent lineups as trusted.
			if ([1, 2, 3, 4, 5].includes(Number(evt.event_type)) && evt.player_id) {
				const actorId = String(evt.player_id);
				const actorTeamId = String(evt.team_id ?? '');
				if (actorTeamId === homeTeamId && homeRoster.has(actorId) && !homeLineup.has(actorId)) lineupStateTrusted = false;
				if (actorTeamId === awayTeamId && awayRoster.has(actorId) && !awayLineup.has(actorId)) lineupStateTrusted = false;
			}

			if (evt.home_score > 0) runningHomeScore = evt.home_score;
			if (evt.away_score > 0) runningAwayScore = evt.away_score;

			// Track possessions indicators
			if (evt.event_type === 1 || evt.event_type === 2) { // Made or Missed Field Goal
				stintFga++;
			} else if (evt.event_type === 3) { // Free Throw
				stintFta++;
			} else if (evt.event_type === 4 && Number(reboundSubtype) === 1) { // Explicit or counter-inferred offensive rebound
				stintOreb++;
			} else if (evt.event_type === 5) { // Turnover
				stintTov++;
			}

			// Track substitutions (Event type 8)
			if ((isSub && !continuesSameClockSub) || isPeriodEnd || (i === pEvents.length - 1 && !isGameEnd && !continuesSameClockSub)) {
				const durationSecs = Math.max(0, stintStartSecs - evt.seconds_remaining);

				// Calculate estimated stint possessions: FGA + 0.44 * FTA - OREB + TOV
				const possEst = Math.max(0, Number((stintFga + (0.44 * stintFta) - stintOreb + stintTov).toFixed(1)));
				const segments = possessionSegments.get(period) || [];
				const providerPossessions = possessionMeasured
					? segments.filter((segment) => segment.end >= stintStartIndex && segment.end <= i).length
					: null;

				const homeArray = lineupStateTrusted ? Array.from(homeLineup).sort() : [];
				const awayArray = lineupStateTrusted ? Array.from(awayLineup).sort() : [];

				stints.push({
					stint_id: `${gameId}_${period}_${stintIndex}`,
					game_id: String(gameId),
					competition_id: competitionId ? String(competitionId) : null,
					period: Number(period),
					start_clock: stintStartClock,
					end_clock: evt.clock,
					duration_seconds: durationSecs,
					home_lineup_hash: JSON.stringify(homeArray),
					away_lineup_hash: JSON.stringify(awayArray),
					home_pts: runningHomeScore - stintStartHomePts,
					away_pts: runningAwayScore - stintStartAwayPts,
					possessions: providerPossessions === null ? possEst : providerPossessions,
					possession_source: providerPossessions === null ? 'formula-estimate' : 'provider-marker'
				});

				stintIndex++;
				stintStartIndex = i;
				stintStartClock = evt.clock;
				stintStartSecs = evt.seconds_remaining;
				stintStartHomePts = runningHomeScore;
				stintStartAwayPts = runningAwayScore;
				stintFga = 0;
				stintFta = 0;
				stintOreb = 0;
				stintTov = 0;
			}

			// Update lineup state
			if (evt.player_id) {
				if (evt.event_type === 8) {
					const role = String(evt.sub_type || '').toLowerCase();
					const sourceTeamId = String(evt.team_id ?? '');
					const homeTeamId = String(initialLineups?.homeTeamId ?? '');
					const awayTeamId = String(initialLineups?.awayTeamId ?? '');
					const teamIdToSide = sourceTeamId === homeTeamId ? 'home' : sourceTeamId === awayTeamId ? 'away' : null;
					if (role === 'in' && teamIdToSide === 'home') {
						homeLineup.add(evt.player_id);
					} else if (role === 'in' && sourceTeamId === awayTeamId) {
						awayLineup.add(evt.player_id);
					} else if (role === 'out') {
						homeLineup.delete(evt.player_id);
						awayLineup.delete(evt.player_id);
					} else if (teamIdToSide === 'home') {
						const removed = homeLineup.delete(evt.player_id);
						if (removed && evt.secondary_player_id) homeLineup.add(evt.secondary_player_id);
					} else if (teamIdToSide === 'away') {
						const removed = awayLineup.delete(evt.player_id);
						if (removed && evt.secondary_player_id) awayLineup.add(evt.secondary_player_id);
					} else if (homeLineup.has(evt.player_id)) {
						homeLineup.delete(evt.player_id);
						if (evt.secondary_player_id) homeLineup.add(evt.secondary_player_id);
					} else if (awayLineup.has(evt.player_id)) {
						awayLineup.delete(evt.player_id);
						if (evt.secondary_player_id) awayLineup.add(evt.secondary_player_id);
					}
				} else if (!hasStartingFive) {
					// Add active player to on-court set if not already present
					if (homeLineup.size < 5) {
						homeLineup.add(evt.player_id);
					} else if (awayLineup.size < 5 && !homeLineup.has(evt.player_id)) {
						awayLineup.add(evt.player_id);
					}
				}
			}
			previousEventWasSubAtSameClock = isSub;
			previousEventSecondsRemaining = isSub ? Number(evt.seconds_remaining) : null;
		}
		activeHomeLineup = homeLineup;
		activeAwayLineup = awayLineup;
	}

	return stints;
}

/**
 * @description Assigns each stint's five from the provider's rotation intervals.
 *
 * The play-by-play's substitution state can drift from the rotation: a source row
 * can name an outgoing player who is not in the reconstructed five, and from there
 * every later lineup is untrustworthy. The provider rotation is an independent
 * record of when each player was on the court, so the five at a stint's midpoint
 * is the rotation's answer rather than the drifted state's. A side that does not
 * resolve to exactly five distinct roster-valid players is left untouched.
 *
 * @param {Object[]} stints - Stints built from the play-by-play.
 * @param {{id: string, teamId: string, in: number, out: number}[]} intervals - Provider rotation intervals in tenths of a game second.
 * @param {string} homeTeamId - Canonical home team id.
 * @param {string} awayTeamId - Canonical away team id.
 * @param {Record<string, {id: string}[]>} rosterByTeam - Roster by side.
 * @returns {void}
 */
function applyRotationLineups(stints, intervals, homeTeamId, awayTeamId, rosterByTeam) {
	if (!Array.isArray(intervals) || intervals.length === 0) return;
	const rosterIds = (teamId) => new Set((rosterByTeam?.[teamId] || []).map((player) => String(player.id)));
	const homeRoster = rosterIds(homeTeamId);
	const awayRoster = rosterIds(awayTeamId);
	const elapsed = (period, clock) => {
		const length = period <= 4 ? 720 : 300;
		const before = period <= 4 ? (period - 1) * 720 : 4 * 720 + (period - 5) * 300;
		const remaining = parseClockToSeconds(String(clock || ''), period);
		return before + Math.max(0, Math.min(length, length - remaining));
	};
	const five = (teamId, roster, point) => {
		const ids = [...new Set(intervals
			.filter((row) => String(row.teamId) === String(teamId) && row.in <= point && row.out > point)
			.map((row) => String(row.id)))];
		if (ids.length !== 5) return null;
		if (roster.size > 0 && !ids.every((id) => roster.has(id))) return null;
		return ids.sort();
	};
	for (const stint of stints) {
		const period = Number(stint.period);
		const start = elapsed(period, stint.start_clock);
		const end = elapsed(period, stint.end_clock);
		const midpoint = (start + Math.max(start, end)) / 2;
		const point = midpoint * 10 + 0.5;
		const home = five(homeTeamId, homeRoster, point);
		const away = five(awayTeamId, awayRoster, point);
		if (home && away) {
			stint.home_lineup_hash = JSON.stringify(home);
			stint.away_lineup_hash = JSON.stringify(away);
		}
	}
}

/**
 * @description Main transformation function for NBA play-by-play payloads.
 * @param {string} gameId
 * @param {Object} rawJson
 * @returns {{ events: Object[], stints: Object[] }}
 */
export function transformNbaPbp(gameId, rawJson, competitionId = null, initialLineups = null) {
	let rawActions = [];
	let headerMap = null;
	const sourceProvider = String(rawJson?.source || (rawJson?.resultSets ? 'nba_stats_api' : 'nba_cdn'));

	if (!rawJson) {
		return { events: [], stints: [] };
	}

	// 1. Direct array payload
	if (Array.isArray(rawJson)) {
		rawActions = rawJson;
	}
	// 2. Standard CDN structure: rawJson.game.actions or rawJson.game.plays
	else if (rawJson.game && (Array.isArray(rawJson.game.actions) || Array.isArray(rawJson.game.plays))) {
		rawActions = rawJson.game.actions || rawJson.game.plays;
	}
	// 3. Top-level action/play/pbp containers
	else if (Array.isArray(rawJson.actions)) {
		rawActions = rawJson.actions;
	} else if (Array.isArray(rawJson.plays)) {
		rawActions = rawJson.plays;
	} else if (Array.isArray(rawJson.playByPlay)) {
		rawActions = rawJson.playByPlay;
	} else if (Array.isArray(rawJson.play_by_play)) {
		rawActions = rawJson.play_by_play;
	}
	// 4. Stats API structure: resultSets array
	else if (Array.isArray(rawJson.resultSets) && rawJson.resultSets.length > 0) {
		const rSet = rawJson.resultSets.find(s => s && s.name && (s.name.toLowerCase().includes('playbyplay') || s.name.toLowerCase().includes('pbp'))) || rawJson.resultSets[0];
		if (rSet && Array.isArray(rSet.headers) && Array.isArray(rSet.rowSet)) {
			headerMap = {};
			rSet.headers.forEach((h, idx) => {
				headerMap[String(h).toUpperCase()] = idx;
			});
			rawActions = rSet.rowSet;
		}
	}
	// 5. Stats API structure: resultSet object
	else if (rawJson.resultSet && Array.isArray(rawJson.resultSet.headers) && Array.isArray(rawJson.resultSet.rowSet)) {
		headerMap = {};
		rawJson.resultSet.headers.forEach((h, idx) => {
			headerMap[String(h).toUpperCase()] = idx;
		});
		rawActions = rawJson.resultSet.rowSet;
	}
	// 6. Generic object values fallback
	else if (typeof rawJson === 'object') {
		for (const key of Object.keys(rawJson)) {
			if (Array.isArray(rawJson[key]) && rawJson[key].length > 0) {
				rawActions = rawJson[key];
				break;
			}
		}
	}

	const compId = competitionId || (rawJson && (rawJson.competitionId || rawJson.competition_id)) || null;
	const events = rawActions.map((action, index) => parseRawAction(gameId, action, index, headerMap, compId, sourceProvider));

	// Carry over cumulative score if raw payload actions omit score on non-scoring plays
	let currentHomeScore = 0;
	let currentAwayScore = 0;
	for (const evt of events) {
		if (evt.home_score > currentHomeScore) currentHomeScore = evt.home_score;
		else evt.home_score = currentHomeScore;

		if (evt.away_score > currentAwayScore) currentAwayScore = evt.away_score;
		else evt.away_score = currentAwayScore;
	}
	resolveSubstitutionPlayers(events, initialLineups);

	const stints = buildStintsFromEvents(gameId, events, compId, initialLineups);
	applyRotationLineups(
		stints,
		initialLineups?.rotationIntervals,
		String(initialLineups?.homeTeamId ?? ''),
		String(initialLineups?.awayTeamId ?? ''),
		initialLineups?.rosterByTeam || {},
	);

	return { events, stints };
}
