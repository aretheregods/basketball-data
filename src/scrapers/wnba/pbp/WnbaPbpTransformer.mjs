/**
 * @description Clock converter utility. Converts ISO 8601 duration string (e.g., "PT08M45.00S")
 * or standard clock string ("08:45") into total seconds remaining in period.
 * @param {string} clockStr - Clock string from event
 * @param {number} period - Quarter or OT period
 * @returns {number} - Seconds remaining in current period
 */
export function parseClockToSeconds(clockStr, period) {
	if (!clockStr) return 0;
	let min = 0;
	let sec = 0;

	if (typeof clockStr === 'string' && clockStr.startsWith('PT')) {
		// ISO 8601 duration format e.g. PT08M45.00S or PT08M45S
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
 * @description Helper to format seconds back to MM:SS string
 * @param {number} totalSeconds
 * @returns {string}
 */
function formatSecondsToClock(totalSeconds) {
	const mins = Math.floor(totalSeconds / 60);
	const secs = Math.floor(totalSeconds % 60);
	return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * @description Normalizes raw action object from CDN JSON or Stats API rowSet into flat event structure.
 * @param {string} gameId
 * @param {Object|Array} action
 * @param {number} index
 * @param {Record<string, number>} [headerMap] - Optional map if action is Stats API array row
 * @returns {Object}
 */
function normalizeOptionalId(value) {
	if (value === null || value === undefined || String(value).trim() === '' || String(value).trim() === '0') return null;
	return String(value);
}

function parseRawAction(gameId, action, index, headerMap = null, competitionId = null, lineupContext = null) {
	let actionNumber, period, clock, eventType, subType, teamId, playerId, secondaryPlayerId;
	let description, homeScore, awayScore, locX, locY, shotDistance, isScoringPlay, possessionTeamId;

	if (Array.isArray(action) && headerMap) {
		// Stats API rowSet array with case-insensitive header lookup
		actionNumber = action[headerMap['EVENTNUM']] ?? action[headerMap['ACTIONID']] ?? action[headerMap['EVENT_NUM']];
		period = action[headerMap['PERIOD']] ?? action[headerMap['PERIODNUM']];
		clock = action[headerMap['PCTIMESTRING']] ?? action[headerMap['CLOCK']] ?? action[headerMap['TIME_REMAINING']];
		eventType = action[headerMap['EVENTMSGTYPE']] ?? action[headerMap['EVENTTYPE']] ?? action[headerMap['ACTIONTYPE']];
		subType = action[headerMap['EVENTMSGACTIONTYPE']] ?? action[headerMap['SUBTYPE']] ?? action[headerMap['ACTIONSUBTYPE']];

		const rawTeamId = action[headerMap['PLAYER1_TEAM_ID']] ?? action[headerMap['TEAM_ID']] ?? action[headerMap['TEAMID']];
		teamId = normalizeOptionalId(rawTeamId);

		const rawPlayerId = action[headerMap['PLAYER1_ID']] ?? action[headerMap['PERSON_ID']] ?? action[headerMap['PLAYERID']] ?? action[headerMap['PERSONID']];
		playerId = normalizeOptionalId(rawPlayerId);

		const rawSecondaryPlayerId = action[headerMap['PLAYER2_ID']] ?? action[headerMap['PERSON2_ID']] ?? action[headerMap['ASSIST_PLAYER_ID']] ?? action[headerMap['BLOCK_PLAYER_ID']];
		secondaryPlayerId = normalizeOptionalId(rawSecondaryPlayerId);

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
		isScoringPlay = (eventType === 1 || (eventType === 3 && scoreStr)) ? 1 : 0;
	} else if (action && typeof action === 'object') {
		// CDN Live / Stats API JSON object
		actionNumber = action.actionId ?? action.actionNumber ?? action.eventNum ?? action.eventId ?? action.event_num ?? (index + 1);
		period = action.period ?? action.periodNumber ?? action.quarter ?? 1;

		const rawClock = action.clock ?? action.pcTimeString ?? action.timeRemaining ?? action.time_remaining ?? "10:00";
		if (typeof rawClock === 'string' && rawClock.startsWith('PT')) {
			const secs = parseClockToSeconds(rawClock, period);
			clock = formatSecondsToClock(secs);
		} else {
			clock = String(rawClock);
		}

		let rawEvtType = action.actionType ?? action.eventMsgType ?? action.eventType ?? action.type ?? action.event_type;

		// Handle string actionType values (e.g. 'period', 'jump ball', 'substitution', 'shot', 'foul', 'rebound', 'turnover', 'freethrow')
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
		teamId = normalizeOptionalId(rawTeamId);
		// The 2025 WNBA feed leaves `teamId` at zero on a team rebound and on a
		// turnover, and states which side holds the ball in `location` instead.
		// That is the provider's own declaration of the team, not a count read
		// off the shot outcome, so the side grounds the team id when the lineup
		// context names the game's two sides.
		if (!teamId && (Number(eventType) === 4 || Number(eventType) === 5)) {
			const side = String(action.location ?? '').trim().toLowerCase();
			const homeTeamId = normalizeOptionalId(lineupContext?.homeTeamId);
			const awayTeamId = normalizeOptionalId(lineupContext?.awayTeamId);
			if (side === 'h' && homeTeamId) teamId = homeTeamId;
			else if (side === 'v' && awayTeamId) teamId = awayTeamId;
		}

		const rawPlayerId = action.personId ?? action.playerId ?? action.player_id ?? action.person1Id ?? action.player1Id ?? action.player1_id;
		playerId = normalizeOptionalId(rawPlayerId);

		const rawSecondaryPlayerId = action.assistPersonId || action.blockPersonId || action.foulPersonId || action.person2Id || action.player2Id || action.secondaryPlayerId || action.player2_id || null;
		secondaryPlayerId = normalizeOptionalId(rawSecondaryPlayerId);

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
		// The 2026 CDN feed states which team holds the ball on every live
		// action. It is the provider's own possession marker, not a count
		// derived from shot outcomes. The 2025 feed and the Stats API rows do
		// not carry it, so those events keep a null marker.
		possessionTeamId = normalizeOptionalId(action.possession ?? action.possessionTeamId ?? action.possession_team_id);

		isScoringPlay = (action.isFieldGoal === 1 || action.shotResult === 'made' || eventType === 1 || (eventType === 3 && action.shotResult === 'made')) ? 1 : 0;
	} else {
		actionNumber = index + 1;
		period = 1;
		clock = "10:00";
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
		isScoringPlay = 0;
		possessionTeamId = null;
	}

	const parsedEventType = Number(eventType);
	const safeEventType = (!isNaN(parsedEventType) && eventType !== null && eventType !== undefined) ? parsedEventType : 0;

	const parsedPeriod = Number(period);
	const safePeriod = (!isNaN(parsedPeriod) && period !== null && period !== undefined) ? parsedPeriod : 1;

	const subTypeText = subType === null || subType === undefined ? '' : String(subType).trim();
	const parsedSubType = Number(subTypeText);
	const safeSubType = !subTypeText ? null : Number.isFinite(parsedSubType) ? parsedSubType : subTypeText;

	const secsRemaining = parseClockToSeconds(clock, safePeriod);

	return {
		event_id: `${gameId}_${actionNumber ?? (index + 1)}_${index}`,
		game_id: String(gameId),
		competition_id: competitionId ? String(competitionId) : null,
		period: safePeriod,
		clock: String(clock || "00:00"),
		seconds_remaining: isNaN(secsRemaining) ? 0 : secsRemaining,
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
		possession_team_id: possessionTeamId,
		is_scoring_play: isScoringPlay ? 1 : 0
	};
}

function normalizePlayerAlias(value) {
	return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function resolveSubstitutionPlayers(events, lineupContext) {
	const rosterByTeam = lineupContext?.rosterByTeam || {};
	const aliasesByTeam = new Map();
	for (const [teamId, players] of Object.entries(rosterByTeam)) {
		const aliases = new Map();
		for (const player of Array.isArray(players) ? players : []) {
			const id = normalizeOptionalId(player?.player_id ?? player?.id);
			const name = String(player?.player_name ?? player?.name ?? '').trim();
			if (!id || !name) continue;
			const parts = name.split(/[\s,]+/).filter(Boolean);
			const adjacentPairs = parts.slice(0, -1).map((part, index) => `${part} ${parts[index + 1]}`);
			for (const candidate of [name, ...parts, ...adjacentPairs, parts.length > 1 ? `${parts[0]} ${parts.at(-1)}` : '']) {
				const alias = normalizePlayerAlias(candidate);
				if (!alias) continue;
				if (!aliases.has(alias)) aliases.set(alias, new Set());
				aliases.get(alias).add(id);
			}
		}
		aliasesByTeam.set(String(teamId), aliases);
	}
	for (const event of events) {
		if (event.event_type !== 8 || event.secondary_player_id || ['in', 'out'].includes(String(event.sub_type || '').toLowerCase())) continue;
		const match = String(event.description || '').match(/\bSUB(?:STITUTION)?\s*:\s*(.+?)\s+FOR\s+(.+)$/i);
		if (!match) continue;
		const candidates = aliasesByTeam.get(String(event.team_id ?? ''))?.get(normalizePlayerAlias(match[1]));
		if (candidates?.size === 1) event.secondary_player_id = [...candidates][0];
	}
}

function clearTeamActors(events, lineupContext) {
	const teamIds = new Set([lineupContext?.homeTeamId, lineupContext?.awayTeamId]
		.map(normalizeOptionalId).filter(Boolean));
	if (teamIds.size === 0) return;
	for (const event of events) {
		if (teamIds.has(String(event.player_id ?? ''))) event.player_id = null;
		if (teamIds.has(String(event.secondary_player_id ?? ''))) event.secondary_player_id = null;
	}
}

function clearUnrosteredTeamTechnicalActors(events, lineupContext) {
	const rosterIds = new Set(Object.values(lineupContext?.rosterByTeam || {})
		.flatMap((players) => Array.isArray(players) ? players : [])
		.map((player) => normalizeOptionalId(player?.player_id ?? player?.id)).filter(Boolean));
	if (rosterIds.size === 0) return;
	for (const event of events) {
		if (event.event_type === 6 && String(event.description || '').trim().toLowerCase() === 'team foul technical'
			&& event.player_id && !rosterIds.has(String(event.player_id))) event.player_id = null;
	}
}

/** Reconstruct stints only from verified starters and team-scoped substitutions. */
function buildStintsFromEvents(gameId, events, competitionId = null, lineupContext = null) {
	const stints = [];
	const homeTeamId = String(lineupContext?.homeTeamId ?? '');
	const awayTeamId = String(lineupContext?.awayTeamId ?? '');
	const rosterByTeam = lineupContext?.rosterByTeam || {};
	const rosterIds = (players) => new Set((Array.isArray(players) ? players : [])
		.map((player) => normalizeOptionalId(player?.player_id ?? player?.id)).filter(Boolean));
	const homeRoster = rosterIds(rosterByTeam[homeTeamId]);
	const awayRoster = rosterIds(rosterByTeam[awayTeamId]);
	const validLineup = (ids, roster) => Array.isArray(ids) && ids.length === 5 && new Set(ids.map(String)).size === 5
		&& (roster.size === 0 || ids.every((id) => roster.has(String(id))));
	let homeLineup = new Set(validLineup(lineupContext?.home, homeRoster) ? lineupContext.home.map(String) : []);
	let awayLineup = new Set(validLineup(lineupContext?.away, awayRoster) ? lineupContext.away.map(String) : []);
	let lineupStateTrusted = homeLineup.size === 5 && awayLineup.size === 5;

	const periodMap = new Map();
	for (const event of events) {
		if (!periodMap.has(event.period)) periodMap.set(event.period, []);
		periodMap.get(event.period).push(event);
	}

	// The provider's marker is usable only when every live action carries it:
	// a game with a gap would otherwise mix a measured count with a guessed
	// one under the same label. Period boundaries (period start, period end,
	// game end) carry no holding team and are excluded from the check.
	const possessionMeasured = events.length > 0 && events.every((event) =>
		[0, 12, 13].includes(Number(event.event_type)) || Boolean(event.possession_team_id));
	// A possession is the run of actions that share one holding team. A stint
	// counts the possessions that end inside it, because the ending action
	// carries the points: a made shot, a turnover or the rebound that hands
	// the ball over. Counting starts instead would leave a stint that opens
	// mid-possession with points and no exposure.
	const possessionSegments = new Map();
	for (const [period, periodEvents] of periodMap.entries()) {
		const segments = [];
		let start = -1;
		let team = null;
		periodEvents.forEach((event, index) => {
			const marker = event.possession_team_id || null;
			if (!marker) return;
			if (team === null) {
				team = marker;
				start = index;
			} else if (marker !== team) {
				segments.push({ start, end: index - 1 });
				team = marker;
				start = index;
			}
		});
		if (team !== null) segments.push({ start, end: periodEvents.length - 1 });
		possessionSegments.set(period, segments);
	}

	for (const [period, periodEvents] of periodMap.entries()) {
		const periodLineups = lineupContext?.lineupsByPeriod?.[String(period)];
		if (periodLineups) {
			if (validLineup(periodLineups.home, homeRoster) && validLineup(periodLineups.away, awayRoster)) {
				homeLineup = new Set(periodLineups.home.map(String));
				awayLineup = new Set(periodLineups.away.map(String));
				lineupStateTrusted = true;
			} else {
				homeLineup.clear();
				awayLineup.clear();
				lineupStateTrusted = false;
			}
		}

		let stintIndex = 1;
		let stintStartIndex = -1;
		let startClock = periodEvents[0]?.clock || (period <= 4 ? '10:00' : '05:00');
		let startSeconds = periodEvents[0]?.seconds_remaining ?? (period <= 4 ? 600 : 300);
		let startHomeScore = periodEvents[0]?.home_score || 0;
		let startAwayScore = periodEvents[0]?.away_score || 0;
		let runningHomeScore = startHomeScore;
		let runningAwayScore = startAwayScore;
		let fga = 0, fta = 0, oreb = 0, tov = 0;
		let previousSubAtSameClock = false;
		let previousSubSeconds = null;

		for (let index = 0; index < periodEvents.length; index++) {
			const event = periodEvents[index];
			const isSub = event.event_type === 8;
			const isPeriodEnd = event.event_type === 13;
			const isGameEnd = event.event_type === 0 && /^game end$/i.test(String(event.description || '').trim());
			const sameClockSubRun = isSub && previousSubAtSameClock && previousSubSeconds === Number(event.seconds_remaining);

			// A shot, turnover or rebound credited to a player the lineup does not
			// hold is an error in that action row, not evidence about who is on the
			// floor: only a substitution changes the five. The declared substitution
			// direction grounds the lineup, so the actor check is not used to
			// invalidate it (the 2025 WNBA feed credits bench players on live
			// actions while its `SUB: X FOR Y` rows still name both players).

			if (event.home_score > 0) runningHomeScore = event.home_score;
			if (event.away_score > 0) runningAwayScore = event.away_score;
			if (event.event_type === 1 || event.event_type === 2) fga++;
			else if (event.event_type === 3) fta++;
			else if (event.event_type === 4 && ['1', 'offensive', 'offensive rebound'].includes(String(event.sub_type).toLowerCase())) oreb++;
			else if (event.event_type === 5) tov++;

			const shouldClose = (isSub && !sameClockSubRun) || isPeriodEnd
				|| (index === periodEvents.length - 1 && !isGameEnd && !sameClockSubRun);
			if (shouldClose) {
				const homeArray = lineupStateTrusted && homeLineup.size === 5 ? [...homeLineup].sort() : [];
				const awayArray = lineupStateTrusted && awayLineup.size === 5 ? [...awayLineup].sort() : [];
				// The possession that ends at the action closing this stint
				// belongs to it; a possession that ends exactly at the
				// substitution opening the next stint belonged to that one.
				const segments = possessionSegments.get(period) || [];
				const providerPossessions = possessionMeasured
					? segments.filter((segment) => segment.end > stintStartIndex && segment.end <= index).length
					: null;
				stints.push({
					stint_id: `${gameId}_${period}_${stintIndex}`,
					game_id: String(gameId),
					competition_id: competitionId ? String(competitionId) : null,
					period: Number(period),
					start_clock: startClock,
					end_clock: event.clock,
					duration_seconds: Math.max(0, startSeconds - event.seconds_remaining),
					home_lineup_hash: JSON.stringify(homeArray),
					away_lineup_hash: JSON.stringify(awayArray),
					home_pts: runningHomeScore - startHomeScore,
					away_pts: runningAwayScore - startAwayScore,
					possessions: providerPossessions === null
						? Math.max(0, Number((fga + (0.44 * fta) - oreb + tov).toFixed(1)))
						: providerPossessions,
					possession_source: providerPossessions === null ? 'formula-estimate' : 'provider-marker',
				});
				stintIndex++;
				stintStartIndex = index;
				startClock = event.clock;
				startSeconds = event.seconds_remaining;
				startHomeScore = runningHomeScore;
				startAwayScore = runningAwayScore;
				fga = 0; fta = 0; oreb = 0; tov = 0;
			}

			if (isSub) {
				const role = String(event.sub_type || '').toLowerCase();
				const teamId = String(event.team_id ?? '');
				const lineup = teamId === homeTeamId ? homeLineup : teamId === awayTeamId ? awayLineup : null;
				const roster = teamId === homeTeamId ? homeRoster : teamId === awayTeamId ? awayRoster : null;
				const playerId = String(event.player_id ?? '');
				if (!lineup || !roster || !playerId) {
					lineupStateTrusted = false;
				} else if (role === 'out') {
					if (!lineup.delete(playerId)) lineupStateTrusted = false;
				} else if (role === 'in') {
					if (roster.size > 0 && !roster.has(playerId)) lineupStateTrusted = false;
					lineup.add(playerId);
				} else if (lineup.delete(playerId) && event.secondary_player_id) {
					const incoming = String(event.secondary_player_id);
					if (roster.size > 0 && !roster.has(incoming)) lineupStateTrusted = false;
					lineup.add(incoming);
				} else {
					lineupStateTrusted = false;
				}
				const nextEvent = periodEvents[index + 1];
				const nextIsSameClockSub = nextEvent?.event_type === 8
					&& Number(nextEvent.seconds_remaining) === Number(event.seconds_remaining);
				if (!nextIsSameClockSub && (homeLineup.size !== 5 || awayLineup.size !== 5)) lineupStateTrusted = false;
			}
			previousSubAtSameClock = isSub;
			previousSubSeconds = isSub ? Number(event.seconds_remaining) : null;
		}
	}
	return stints;
}

/**
 * @description Main transformation function for WNBA play-by-play payloads.
 * @param {string} gameId
 * @param {Object} rawJson
 * @returns {{ events: Object[], stints: Object[] }}
 */
export function transformWnbaPbp(gameId, rawJson, competitionId = null, lineupContext = null) {
	let rawActions = [];
	let headerMap = null;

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
	const events = rawActions.map((action, index) => parseRawAction(gameId, action, index, headerMap, compId, lineupContext));

	// Carry over cumulative score if raw payload actions omit score on non-scoring plays
	let currentHomeScore = 0;
	let currentAwayScore = 0;
	for (const evt of events) {
		if (evt.home_score > currentHomeScore) currentHomeScore = evt.home_score;
		else evt.home_score = currentHomeScore;

		if (evt.away_score > currentAwayScore) currentAwayScore = evt.away_score;
		else evt.away_score = currentAwayScore;
	}

	clearTeamActors(events, lineupContext);
	clearUnrosteredTeamTechnicalActors(events, lineupContext);
	resolveSubstitutionPlayers(events, lineupContext);
	// The 2025 WNBA feed states neither a substitution direction nor complete
	// out/in pairs: in 326 of the 327 captured games at least one same-clock
	// cluster holds an odd number of rows, so at least one side would have to play
	// with four or six players. The lineup cannot be stated from that feed, and
	// inferring the direction per row would be a guess that silently moves wrong
	// players on and off the floor. Withhold the stints instead and let the
	// exposure gate measure the absence; the 2026 feed carries `out`/`in` and is
	// transformed normally.
	const substitutionEvents = events.filter((event) => event.event_type === 8);
	const statesSubstitutionDirection = substitutionEvents.some((event) => {
		const direction = String(event.sub_type || '').trim().toLowerCase();
		return direction === 'out' || direction === 'in' || Boolean(event.secondary_player_id);
	});
	const stints = substitutionEvents.length > 0 && !statesSubstitutionDirection
		? []
		: buildStintsFromEvents(gameId, events, compId, lineupContext);

	return { events, stints };
}
