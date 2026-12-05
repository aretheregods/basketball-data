/**
 * @description Clock converter utility for FIBA / NBL LiveStats.
 * Converts FIBA clock strings ("10:00", "08:45.5") or ISO duration ("PT10M00S") into seconds remaining in period.
 * @param {string} clockStr
 * @param {number} [period=1]
 * @returns {number}
 */
export function parseFibaClockToSeconds(clockStr, period = 1) {
	if (!clockStr) return 0;
	if (typeof clockStr === 'number') return clockStr;

	let min = 0;
	let sec = 0;

	if (typeof clockStr === 'string' && clockStr.startsWith('PT')) {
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
 * @description Calculates total game seconds remaining for FIBA 10-minute quarters (600s) & 5-minute OTs (300s).
 * @param {number} period - Quarter (1-4) or OT (5+)
 * @param {number} secondsInPeriod
 * @returns {number}
 */
export function calculateGameSecondsRemaining(period, secondsInPeriod) {
	const safePeriod = Number(period) || 1;
	const safeSecs = Number(secondsInPeriod) || 0;

	if (safePeriod <= 4) {
		return Number((((4 - safePeriod) * 600) + safeSecs).toFixed(2));
	}
	return Number(safeSecs.toFixed(2));
}

/**
 * @description Normalizes raw action text / type into standard event codes.
 * @param {string} textRaw
 * @param {string} actionType
 * @param {boolean} [success=false]
 * @returns {string}
 */
export function normalizeNblAction(textRaw, actionType, success = false) {
	const text = String(textRaw || '').toLowerCase();
	const type = String(actionType || '').toLowerCase();

	if (type === '3pt' || type.includes('3pt') || type === '3fgm') {
		return success || text.includes('made') || text.includes('make') ? '3FGM' : '3FGA';
	}
	if (type === '2pt' || type.includes('2pt') || type === '2fgm' || type === 'dunk' || type === 'layup') {
		return success || text.includes('made') || text.includes('make') ? '2FGM' : '2FGA';
	}
	if (type === 'freethrow' || type.includes('freethrow') || type.includes('free throw') || type === 'ftm') {
		return success || text.includes('made') || text.includes('make') ? 'FTM' : 'FTA';
	}

	if (type.includes('3fga') || (text.includes('3pt') && text.includes('miss'))) return '3FGA';
	if (text.includes('3pt') && (text.includes('made') || text.includes('make'))) return '3FGM';
	if (type.includes('2fga') || ((text.includes('2pt') || text.includes('layup') || text.includes('jump shot') || text.includes('shot')) && text.includes('miss'))) return '2FGA';
	if (text.includes('dunk') || ((text.includes('2pt') || text.includes('layup') || text.includes('jump shot') || text.includes('shot')) && (text.includes('made') || text.includes('make')))) return '2FGM';
	if (type.includes('fta') || (text.includes('free throw') && text.includes('miss'))) return 'FTA';
	if (text.includes('free throw') && (text.includes('made') || text.includes('make'))) return 'FTM';

	if (type.includes('rebound') || text.includes('rebound')) {
		if (text.includes('offensive') || text.includes('off')) return 'ORB';
		return 'DRB';
	}
	if (type.includes('orb') || text.includes('offensive rebound')) return 'ORB';
	if (type.includes('drb') || text.includes('defensive rebound')) return 'DRB';

	if (type.includes('turnover') || type === 'tov' || text.includes('turnover') || text.includes('bad pass') || text.includes('out of bounds')) return 'TOV';
	if (type.includes('steal') || type === 'stl' || text.includes('steal')) return 'STL';
	if (type.includes('foul') || text.includes('foul')) return 'FOUL';
	if (type.includes('block') || type === 'blk' || text.includes('block')) return 'BLK';
	if (type.includes('sub') || text.includes('substitution') || text.includes('sub in') || text.includes('sub out')) return 'SUB';

	return actionType || 'OTHER';
}

/**
 * @description Extracts a stable scalar identifier from a feed entity that may be either a
 * plain ID string or an embedded object. Rosetta payloads attach full player/team objects to
 * every action, so stringifying them directly yields "[object Object]". Prefers `external_id`
 * so the result stays in the same ID space as the normalized boxscore (`external_id || id`).
 * @param {any} entity - Feed entity: scalar ID, object with `external_id`/`id`, or nullish.
 * @returns {string|null} Scalar identifier, or null when none is available.
 */
export function extractEntityId(entity) {
	if (entity === null || entity === undefined || entity === '') return null;
	if (typeof entity === 'object') {
		const id = entity.external_id || entity.id || '';
		return id ? String(id) : null;
	}
	const value = String(entity).trim();
	// Guard against an already-stringified unidentified object leaking through.
	return value && value !== '[object Object]' ? value : null;
}

/**
 * @description Identifies a structural feed action that closes a period or the game. Such
 * actions carry no clock in the Rosetta payload, so they must be anchored to the end of their
 * period (00:00) rather than defaulting to the period start.
 * @param {Object} action - Raw play-by-play action.
 * @returns {boolean} True when the action marks a period/game completion.
 */
function isCompletionAction(action) {
	const text = String(action?.readable_action_type || action?.text || action?.description || '').toLowerCase();
	const subType = String(action?.sub_type || action?.subType || '').toLowerCase();
	return text.includes('complete') || text.includes('confirmed') || subType === 'confirmed';
}

/**
 * @description Resolves the period-start clock string for a period (10:00 for quarters, 05:00
 * for overtime). Used as the fallback clock for structural period-start actions.
 * @param {number} period
 * @returns {string} Period-start clock.
 */
function periodStartClock(period) {
	return Number(period) <= 4 ? '10:00' : '05:00';
}

/**
 * @description Removes exact duplicate actions from a provider payload.
 *
 * The Rosetta NBL feed occasionally repeats an action verbatim (same action_id
 * and body), which doubles the possession estimate if the transform consumes it.
 * Only exact duplicates are removed: two actions that share an id but differ in
 * content are both kept so a corrected provider row is not silently discarded.
 * @param {Object[]} actions - Raw play-by-play actions.
 * @returns {Object[]} Actions with exact repeats removed.
 */
export function dedupeNblActions(actions) {
	if (!Array.isArray(actions)) return [];
	const seen = new Set();
	const unique = [];
	for (const action of actions) {
		const key = JSON.stringify(action);
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(action);
	}
	return unique;
}

/**
 * @description Sorts raw play-by-play actions into chronological order. The Rosetta/NBL feed
 * is not reliably ordered (some games arrive newest-first, others carry late-logged actions
 * out of sequence), so stint construction and running-score accumulation require an explicit
 * sort. The game clock counts down within a period, so chronological order is descending clock
 * with `action_id` breaking ties. Clock-less structural markers are anchored to the period
 * start (pending/start) or period end (completion).
 * @param {Object[]} actions - Raw play-by-play actions.
 * @returns {Object[]} New array in chronological order.
 */
export function sortActionsChronologically(actions) {
	if (!Array.isArray(actions)) return [];
	const periodOf = action => {
		const value = parseInt(action?.period ?? action?.quarter ?? 1, 10);
		return Number.isFinite(value) ? value : 1;
	};
	const clockOf = action => {
		const raw = action?.gt ?? action?.clock ?? action?.time;
		if (raw === null || raw === undefined || raw === '') {
			return isCompletionAction(action) ? 0 : parseFibaClockToSeconds(periodStartClock(periodOf(action)), periodOf(action));
		}
		return parseFibaClockToSeconds(raw, periodOf(action));
	};
	const idOf = action => {
		const value = Number(action?.action_id ?? action?.actionNumber ?? action?.actionId ?? action?.eventNum);
		return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
	};

	return actions
		.map((action, index) => ({ action, index }))
		.sort((left, right) => {
			const periodDelta = periodOf(left.action) - periodOf(right.action);
			if (periodDelta !== 0) return periodDelta;

			const leftClock = clockOf(left.action);
			const rightClock = clockOf(right.action);
			if (leftClock !== rightClock) return rightClock - leftClock;

			const idDelta = idOf(left.action) - idOf(right.action);
			if (idDelta !== 0) return idDelta;

			return left.index - right.index;
		})
		.map(entry => entry.action);
}

/**
 * @description Resolves successful scoring actions that the feed recorded without a player
 * attribution. Uses the and-one signature: a made field goal immediately followed by an
 * attributed free throw at the same period/clock from the same team was scored by the
 * free-throw shooter (the player fouled in the act of shooting). Makes that cannot be
 * resolved under those constraints are omitted so callers never guess. Actions are sorted
 * chronologically first, so the and-one free throw is always scanned after its make
 * regardless of the feed's own ordering.
 * @param {Object[]} actions - Play-by-play action list (Rosetta `play_by_play` entries).
 * @returns {Map<string, Object>} Map of stringified `action_id` to the attributed player object.
 */
export function resolveUnattributedMakes(actions) {
	const resolved = new Map();
	if (!Array.isArray(actions)) return resolved;
	const ordered = sortActionsChronologically(actions);

	const isUnattributedMake = action =>
		action &&
		action.success === true &&
		!action.player &&
		action.action_id !== undefined &&
		action.action_id !== null &&
		['2pt', '3pt', 'freeThrow'].includes(action.action_type);

	for (let i = 0; i < ordered.length; i++) {
		const make = ordered[i];
		if (!isUnattributedMake(make)) continue;
		const period = String(make.period ?? '');
		const clock = make.clock !== undefined && make.clock !== null ? String(make.clock) : null;
		const teamId = extractEntityId(make.team);

		// Scan forward within the same period for the and-one free throw (bounded window).
		for (let j = i + 1; j < ordered.length && j <= i + 15; j++) {
			const next = ordered[j];
			if (String(next.period ?? '') !== period) break;
			if (next.action_type !== 'freeThrow' || !next.player) continue;
			const nextClock = next.clock !== undefined && next.clock !== null ? String(next.clock) : null;
			if (clock !== null && nextClock !== null && clock !== nextClock) continue;
			const nextTeamId = extractEntityId(next.team);
			if (teamId && nextTeamId && teamId !== nextTeamId) continue;
			resolved.set(String(make.action_id), next.player);
			break;
		}
	}
	return resolved;
}

/**
 * @description Parses a Rosetta duration string ("MM:SS" or decimal minutes) into seconds.
 * @param {any} value - Duration value from the feed.
 * @returns {number} Duration in seconds (0 when unparseable).
 */
function parseDurationSeconds(value) {
	if (typeof value === 'string' && value.includes(':')) {
		const [minutes, seconds] = value.split(':').map(Number);
		return (Number.isFinite(minutes) ? minutes : 0) * 60 + (Number.isFinite(seconds) ? seconds : 0);
	}
	const numeric = Number(value);
	return Number.isFinite(numeric) ? numeric * 60 : 0;
}

/**
 * @description Extracts the starting five from a Rosetta payload's `player_match_statistics`
 * (period 0 rows flagged `starter`). Some seasons omit the starter flag entirely; in that case
 * the five players with the most minutes are used as the starting five, since starters almost
 * always lead their team in minutes. Seeding lineups with the real starters avoids the drift
 * caused by inferring the on-court five from whichever players happen to appear first in
 * play-by-play events — a bench player who scores early otherwise displaces a starter, and the
 * starter's later "out" substitution becomes a no-op that inflates the lineup past five.
 * @param {any} rawJson - Raw Rosetta payload (wrapper object with `data` is supported).
 * @param {string|null} homeTeamId - Resolved home team ID.
 * @param {string|null} awayTeamId - Resolved away team ID.
 * @returns {{ home: string[], away: string[] }} Starter IDs for each side (may be empty).
 */
function extractStartingLineups(rawJson, homeTeamId, awayTeamId, orderedActions = []) {
	const result = { home: [], away: [] };
	const data = rawJson?.data ? rawJson.data : rawJson;
	const rows = data && !Array.isArray(data) ? data.player_match_statistics : null;
	if (!Array.isArray(rows)) return result;

	const teamKeyOf = row => extractEntityId(row?.team) || extractEntityId(row?.match?.team) || '';
	const playerIdOf = row => extractEntityId(row?.player);
	const periodRows = rows.filter(row => String(row?.period ?? '0') === '0');

	// Group candidate starters by team (only teams we can resolve from the payload).
	const byTeam = new Map();
	for (const row of periodRows) {
		const playerId = playerIdOf(row);
		if (!playerId) continue;
		const teamKey = teamKeyOf(row);
		if (teamKey !== homeTeamId && teamKey !== awayTeamId) continue;
		if (!byTeam.has(teamKey)) byTeam.set(teamKey, []);
		byTeam.get(teamKey).push({ playerId, starter: row.starter === true, minutes: parseDurationSeconds(row.minutes) });
	}

	const byMinutes = new Map();
	for (const [teamKey, entries] of byTeam.entries()) {
		byMinutes.set(teamKey, [...entries].sort((a, b) => b.minutes - a.minutes).map(entry => entry.playerId));
	}

	// Some seasons omit the starter flag entirely (every 2022 row is `starter: false`).
	// The feed still states who began the game: a player's first substitution in the
	// game is an `Out` exactly when he was on court at tip-off, because a bench
	// player can only enter (`In`) first. That gives the opening five per side from the
	// retained event stream without guessing from minutes, which put a bench player in
	// the five whenever the minutes ranked him higher.
	const firstSubType = new Map();
	for (const action of Array.isArray(orderedActions) ? orderedActions : []) {
		const type = String(action?.action_type || '').toLowerCase();
		if (!type.includes('sub')) continue;
		const subType = String(action?.sub_type || action?.subType || '').toLowerCase();
		const isOut = subType === 'out';
		const isIn = subType === 'in';
		if (!isOut && !isIn) continue;
		const playerId = extractEntityId(action.player);
		const teamKey = extractEntityId(action.team);
		if (!playerId || !teamKey) continue;
		if (!firstSubType.has(playerId)) firstSubType.set(playerId, { isOut, teamKey });
	}
	const startedBySubDirection = new Map();
	for (const [playerId, entry] of firstSubType.entries()) {
		if (!entry.isOut) continue;
		if (!startedBySubDirection.has(entry.teamKey)) startedBySubDirection.set(entry.teamKey, []);
		startedBySubDirection.get(entry.teamKey).push(playerId);
	}

	for (const [teamKey, entries] of byTeam.entries()) {
		let chosen;
		const subDirection = startedBySubDirection.get(teamKey) || [];
		if (entries.some(entry => entry.starter)) {
			chosen = entries.filter(entry => entry.starter).map(entry => entry.playerId);
		} else if (subDirection.length === 5 && new Set(subDirection).size === 5) {
			chosen = subDirection;
		} else {
			chosen = (byMinutes.get(teamKey) || []).slice(0, 5);
		}
		const target = teamKey === homeTeamId ? result.home : result.away;
		for (const id of chosen) {
			if (!target.includes(id)) target.push(id);
		}
	}
	return result;
}

/**
 * @description State Machine to group events by period and track substitutions into 5-on-5 stint intervals.
 * @param {string} gameId
 * @param {Object[]} events
 * @param {string|null} [competitionId=null]
 * @param {string|null} [payloadHomeTeamId=null] - Home team ID from the feed payload, when available.
 * @param {string|null} [payloadAwayTeamId=null] - Away team ID from the feed payload, when available.
 * @param {{home: string[], away: string[]}} [startingLineups] - Optional starting five per side.
 * @returns {Object[]}
 */
function buildStintsFromEvents(gameId, events, competitionId = null, payloadHomeTeamId = null, payloadAwayTeamId = null, startingLineups = null) {
	const stints = [];
	const periodMap = new Map();

	// Determine unique team IDs from events
	const teamIds = [];
	for (const evt of events) {
		if (evt.team_id && !teamIds.includes(evt.team_id)) {
			teamIds.push(evt.team_id);
		}
	}
	// Prefer the payload's home/away identities (Rosetta supplies them); fall back to the
	// historical first-seen convention for feeds without team metadata.
	const homeTeamId = payloadHomeTeamId || teamIds[0] || null;
	const awayTeamId = payloadAwayTeamId || teamIds.find(id => id !== homeTeamId) || null;

	for (const evt of events) {
		if (!periodMap.has(evt.period)) {
			periodMap.set(evt.period, []);
		}
		periodMap.get(evt.period).push(evt);
	}

	// Lineups persist across period breaks: the five players on court at the end of a period
	// start the next one unless the feed records a between-period substitution. Carrying the
	// sets across periods keeps period-start stints populated and lets period-start "Out"
	// events remove the correct player instead of no-op'ing against an empty lineup.
	// Seed with the feed's declared starting five when available. Without this, the first
	// five players seen in play-by-play become the de-facto starters and any later "out" for
	// a real starter is a no-op, growing lineups past five players.
	const homeLineup = new Set(startingLineups?.home || []);
	const awayLineup = new Set(startingLineups?.away || []);

	for (const [period, pEvents] of periodMap.entries()) {
		let stintIndex = 1;

		const defaultStartSecs = period <= 4 ? 600 : 300;
		const defaultStartClock = period <= 4 ? "10:00" : "05:00";

		let stintStartClock = pEvents[0]?.clock || defaultStartClock;
		let stintStartSecs = pEvents[0]?.seconds_remaining ?? defaultStartSecs;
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

			const typeStr = String(evt.event_type || '').toLowerCase();
			const isFieldGoal = typeStr.includes('shot') || typeStr === '1' || typeStr === '2' || typeStr.includes('field goal') || typeStr.includes('fg');
			const isFreeThrow = typeStr.includes('free') || typeStr.includes('ft') || typeStr === '3';
			const isRebound = typeStr.includes('rebound') || typeStr === '4' || typeStr.includes('rb');
			const isTurnover = typeStr.includes('turnover') || typeStr === '5' || typeStr.includes('tov');
			const isSub = typeStr.includes('sub') || typeStr === '8';

			// Team-level events can duplicate player box-score components (notably team ORBs
			// and team turnovers). Match the player-stat possession inputs by counting only
			// events with a resolved player actor; the source event itself remains preserved.
			if (evt.player_id) {
				// A rebound credited immediately after a missed free throw is a dead-ball
				// rebound: the provider logs it, but the ball was not in play, and the
				// official box score never counts it as an offensive rebound. Counting it
				// as a possession-ending event subtracts a possession that does not exist
				// and deflates the live-time possession estimate. The event itself stays
				// in the stream; only its possession weight is withheld.
				const previousEvent = pEvents[i - 1];
				const followsMissedFreeThrow = previousEvent !== undefined
					&& String(previousEvent.event_type || '').toUpperCase() === 'FTA';
				if (isFieldGoal) stintFga++;
				else if (isFreeThrow) stintFta++;
				else if (isRebound && String(evt.sub_type || '').toLowerCase().includes('off')) {
					if (!followsMissedFreeThrow) stintOreb++;
				}
				else if (isTurnover) stintTov++;
			}

			// Substitutions recorded at the same clock happen together during a dead ball, so
			// they must be applied as one batch: emit the stint boundary before the first sub of
			// the batch, then apply every In/Out before the next stint begins. Emitting per sub
			// would produce transient 6+ player lineups between an early "In" and its paired "Out".
			const isSubEvent = event => {
				const type = String(event?.event_type || '').toLowerCase();
				return type.includes('sub') || type === '8';
			};
			const previousEvent = pEvents[i - 1];
			const startsSubBatch = isSub && (!previousEvent
				|| !isSubEvent(previousEvent)
				|| String(previousEvent.clock) !== String(evt.clock));
			const isFinalEvent = i === pEvents.length - 1;

			if (startsSubBatch || (isFinalEvent && !isSub)) {
				const durationSecs = Math.max(0, Number((stintStartSecs - evt.seconds_remaining).toFixed(2)));
				const possEst = Math.max(0, Number((stintFga + (0.44 * stintFta) - stintOreb + stintTov).toFixed(1)));

				const homeArray = Array.from(homeLineup).sort();
				const awayArray = Array.from(awayLineup).sort();

				stints.push({
					stint_id: `${gameId}_stint_${period}_${stintIndex}`,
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

			if (evt.player_id) {
				// When both the event and the game carry team identities, the team match is
				// authoritative; otherwise fall back to lineup membership / first-seen routing.
				const isHomePlayer = (homeTeamId && evt.team_id)
					? evt.team_id === homeTeamId
					: (homeLineup.has(evt.player_id) || (!awayLineup.has(evt.player_id) && homeLineup.size < 5));
				const activeLineup = isHomePlayer ? homeLineup : awayLineup;

				if (isSub) {
					const subType = String(evt.sub_type || '').toLowerCase();
					if (subType === 'in') {
						// Rosetta-style substitution records carry only the entering player.
						activeLineup.add(evt.player_id);
					} else if (subType === 'out') {
						activeLineup.delete(evt.player_id);
					} else {
						// FIBA-style substitution records: `player_id` is the player leaving and
						// `secondary_player_id` the player entering.
						activeLineup.delete(evt.player_id);
						if (evt.secondary_player_id) activeLineup.add(evt.secondary_player_id);
					}
				} else {
					if (isHomePlayer) {
						if (homeLineup.size < 5) homeLineup.add(evt.player_id);
					} else {
						if (awayLineup.size < 5) awayLineup.add(evt.player_id);
					}
				}
			}
		}
	}

	return stints;
}

/**
 * Reassigns a non-scoring scoreboard correction published at a new period's full clock to
 * the preceding period's closing score, while keeping the source event stream untouched.
 * @param {Object[]} events - Chronologically transformed source events.
 * @returns {Object[]} Cloned events with stint-only boundary score normalization applied.
 */
function normalizePeriodStartScoreCorrectionsForStints(events) {
	const normalized = events.map(event => ({ ...event }));
	const periods = [...new Set(normalized.map(event => Number(event.period)))].sort((a, b) => a - b);
	for (const period of periods) {
		if (period <= 1) continue;
		const startSeconds = period <= 4 ? 600 : 300;
		const startEvents = normalized.filter(event => Number(event.period) === period
			&& Number(event.seconds_remaining) === startSeconds);
		const periodStart = startEvents.find(event => String(event.event_type).toLowerCase() === 'period'
			&& String(event.sub_type || '').toLowerCase().includes('start'));
		if (!periodStart) continue;
		const corrected = { home: Number(periodStart.home_score), away: Number(periodStart.away_score) };
		if (!Number.isFinite(corrected.home) || !Number.isFinite(corrected.away)) continue;
		const previousPeriod = period === 11 ? 4 : period - 1;
		const previousEndEvents = normalized.filter(event => Number(event.period) === previousPeriod
			&& Number(event.seconds_remaining) === 0);
		const previousEnd = previousEndEvents.at(-1);
		if (!previousEnd) continue;
		const previousHome = Number(previousEnd.home_score), previousAway = Number(previousEnd.away_score);
		if (!Number.isFinite(previousHome) || !Number.isFinite(previousAway)
			|| (previousHome === corrected.home && previousAway === corrected.away)) continue;
		const hasNonScoringCorrectionRow = startEvents.some(event => String(event.event_type).toLowerCase() !== 'period'
			&& Number(event.is_scoring_play) !== 1
			&& Number(event.home_score) === corrected.home && Number(event.away_score) === corrected.away);
		if (!hasNonScoringCorrectionRow) continue;

		// The first non-scoring rows of a new period can publish a corrected cumulative score
		// after the preceding period has already closed. Apply that score to both boundaries so
		// the correction is included in the prior period and is not attributed to a zero-time
		// lineup in the new period.
		previousEnd.home_score = corrected.home;
		previousEnd.away_score = corrected.away;
		for (const event of startEvents) {
			event.home_score = corrected.home;
			event.away_score = corrected.away;
		}
	}
	return normalized;
}

/**
 * @description Main transformer for NBL play-by-play raw JSON data.
 * Supports payloads from Rosetta Live API, Genius Sports FIBA LiveStats, and Webflow formats.
 * @param {string} gameId
 * @param {Object} rawJson
 * @param {string} [competitionId=null]
 * @returns {{ events: Object[], stints: Object[] }}
 */
export function transformNblPbp(gameId, rawJson, competitionId = null) {
	if (!rawJson) {
		return { events: [], stints: [] };
	}

	// Unwrap wrapper objects if nested in { source, data }
	let dataPayload = rawJson.data ? rawJson.data : rawJson;
	// Capture the payload's home/away team identities before unwrapping to the bare actions
	// array so stints route lineups against the true home side instead of first-seen order.
	let payloadHomeTeamId = null;
	let payloadAwayTeamId = null;
	if (dataPayload && typeof dataPayload === 'object' && !Array.isArray(dataPayload)) {
		payloadHomeTeamId = extractEntityId(dataPayload.home_team);
		payloadAwayTeamId = extractEntityId(dataPayload.away_team);
	}
	if (dataPayload.play_by_play && Array.isArray(dataPayload.play_by_play)) {
		dataPayload = dataPayload.play_by_play;
	}

	let rawEvents = [];
	if (Array.isArray(dataPayload)) {
		rawEvents = dataPayload;
	} else if (Array.isArray(dataPayload.pbp)) {
		rawEvents = dataPayload.pbp;
	} else if (Array.isArray(dataPayload.actions)) {
		rawEvents = dataPayload.actions;
	} else if (Array.isArray(dataPayload.plays)) {
		rawEvents = dataPayload.plays;
	} else if (Array.isArray(dataPayload.events)) {
		rawEvents = dataPayload.events;
	} else if (dataPayload.game && (Array.isArray(dataPayload.game.actions) || Array.isArray(dataPayload.game.plays) || Array.isArray(dataPayload.game.pbp))) {
		rawEvents = dataPayload.game.actions || dataPayload.game.plays || dataPayload.game.pbp;
	}

	// Sort chronologically before transforming. Rosetta payloads arrive in inconsistent order
	// (frequently newest-first), which otherwise produces inverted/zero-length stints and
	// makes and-one resolution scan backwards.
	const orderedActions = sortActionsChronologically(dedupeNblActions(rawEvents));
	const compId = competitionId || (rawJson && (rawJson.competitionId || rawJson.competition_id)) || null;
	// Rosetta occasionally records a made basket without a player; recover those scorers via
	// the and-one free throw that follows so event-level player attribution stays complete.
	const unattributedMakes = resolveUnattributedMakes(orderedActions);
	const events = [];
	let runningHomeScore = 0;
	let runningAwayScore = 0;

	for (let i = 0; i < orderedActions.length; i++) {
		const action = orderedActions[i];

		const period = parseInt(action.period || action.quarter || 1, 10);
		// Clock-less structural actions (period pending/complete, fixture markers) are anchored
		// to the correct end of their period so stint boundaries stay clock-monotonic.
		const rawClock = action.gt ?? action.clock ?? action.time;
		const clockRaw = (rawClock === null || rawClock === undefined || rawClock === '')
			? (isCompletionAction(action) ? '00:00' : periodStartClock(period))
			: rawClock;
		const secondsRemaining = parseFibaClockToSeconds(clockRaw, period);
		const gameSecondsRemaining = calculateGameSecondsRemaining(period, secondsRemaining);

		// Parse cumulative scores without applying them until this row's scoring status is known.
		let nextHomeScore = runningHomeScore;
		let nextAwayScore = runningAwayScore;
		if (action.score_1 !== undefined && action.score_1 !== null) nextHomeScore = parseInt(action.score_1, 10);
		else if (action.s1 !== undefined && action.s1 !== null) nextHomeScore = parseInt(action.s1, 10);
		else if (action.scoreHome !== undefined) nextHomeScore = parseInt(action.scoreHome, 10);
		else if (action.homeScore !== undefined) nextHomeScore = parseInt(action.homeScore, 10);

		if (action.score_2 !== undefined && action.score_2 !== null) nextAwayScore = parseInt(action.score_2, 10);
		else if (action.s2 !== undefined && action.s2 !== null) nextAwayScore = parseInt(action.s2, 10);
		else if (action.scoreAway !== undefined) nextAwayScore = parseInt(action.scoreAway, 10);
		else if (action.awayScore !== undefined) nextAwayScore = parseInt(action.awayScore, 10);

		if ((action.scoreHome === undefined && action.s1 === undefined && action.score_1 === undefined) && typeof action.score === 'string' && action.score.includes('-')) {
			const parts = action.score.split('-').map(s => parseInt(s.trim(), 10));
			if (Number.isFinite(parts[0])) nextHomeScore = parts[0];
			if (Number.isFinite(parts[1])) nextAwayScore = parts[1];
		}

		const isSuccess = action.success === true || action.success === 1 || action.scoring === 1;
		const eventTypeRaw = action.action_type || action.actionType || action.type || action.eventType || action.desc || action.description || '';
		const textDesc = action.readable_action_type || action.text || action.description || action.desc || '';

		const normalizedType = normalizeNblAction(textDesc, eventTypeRaw, isSuccess);
		const isScoring = isSuccess || action.isFieldGoal === 1 || action.isScoringPlay === 1 || ['2FGM', '3FGM', 'FTM'].includes(normalizedType);
		// NBL payloads can attach an older cumulative scoreboard to a later miss/administrative
		// row at the same clock. Such a row is not evidence that previously recorded points
		// were rescinded; keep the last known score unless a scoring action or explicit correction
		// row supplies the update. Score decreases on scoring actions remain visible for audit.
		if (!isScoring) {
			if (Number.isFinite(nextHomeScore)) nextHomeScore = Math.max(runningHomeScore, nextHomeScore);
			if (Number.isFinite(nextAwayScore)) nextAwayScore = Math.max(runningAwayScore, nextAwayScore);
		}
		if (Number.isFinite(nextHomeScore)) runningHomeScore = nextHomeScore;
		if (Number.isFinite(nextAwayScore)) runningAwayScore = nextAwayScore;

		// Rosetta embeds full objects on `team`/`player`; extract their scalar IDs so events
		// never store "[object Object]". Unattributed makes recover the scorer via and-one.
		const teamId = extractEntityId(action.team)
			|| (action.tno ? String(action.tno) : null)
			|| (action.teamId ? String(action.teamId) : null);
		// Rosetta emits fixture-level markers (`action_type: "fixture"`, or a `system_action_type`
		// of `game`) for the game's start and end. They carry a constant system identifier in
		// the `player` field and no team. Treating that identifier as an actor seeded the
		// lineup with a non-roster player, so every stint in the game then failed roster
		// identity even though the five real players were correct. A fixture marker is not a
		// player event and must never update the on-court five.
		const actionTypeLower = String(action.action_type || '').toLowerCase();
		const systemTypeLower = String(action.system_action_type || '').toLowerCase();
		const isStructuralMarker = actionTypeLower === 'fixture' || systemTypeLower === 'game';
		const andOnePlayer = unattributedMakes.get(String(action.action_id));
		const playerId = isStructuralMarker ? null : extractEntityId(action.player)
			|| (action.personId ? String(action.personId) : null)
			|| (action.playerId ? String(action.playerId) : null)
			|| (andOnePlayer ? extractEntityId(andOnePlayer) : null);
		const structuralTeamId = isStructuralMarker ? null : teamId;
		const secondaryPlayerId = action.subPersonId || action.secondaryPlayerId || action.assistPersonId || null;

		const actionNum = action.action_id ?? action.actionNumber ?? action.actionId ?? action.eventNum ?? (i + 1);

		const locX = (action.coordinates && action.coordinates.x !== undefined) ? Number(action.coordinates.x) : ((action.x !== undefined && action.x !== null) ? Number(action.x) : null);
		const locY = (action.coordinates && action.coordinates.y !== undefined) ? Number(action.coordinates.y) : ((action.y !== undefined && action.y !== null) ? Number(action.y) : null);

		events.push({
			event_id: `${gameId}_pbp_${actionNum}_${i}`,
			source_action_id: action.action_id ?? action.actionNumber ?? action.actionId ?? action.eventNum ?? null,
			game_id: String(gameId),
			competition_id: compId ? String(compId) : null,
			period,
			clock: String(clockRaw),
			seconds_remaining: secondsRemaining,
			game_seconds_remaining: gameSecondsRemaining,
			event_type: normalizedType,
			sub_type: action.sub_type || action.subType ? String(action.sub_type || action.subType) : null,
			team_id: structuralTeamId,
			player_id: playerId,
			secondary_player_id: secondaryPlayerId ? String(secondaryPlayerId) : null,
			description: String(textDesc),
			home_score: runningHomeScore,
			away_score: runningAwayScore,
			loc_x: locX,
			loc_y: locY,
			shot_distance: (action.distance !== undefined && action.distance !== null) ? Number(action.distance) : null,
			is_scoring_play: isScoring ? 1 : 0
		});
	}

	// Rosetta boxscores identify the true starting five; seeding lineups with them prevents
	// early bench scorers from displacing starters and inflating lineups past five players.
	const startingLineups = extractStartingLineups(rawJson, payloadHomeTeamId, payloadAwayTeamId, orderedActions);
	const stintEvents = normalizePeriodStartScoreCorrectionsForStints(events);
	const stints = buildStintsFromEvents(gameId, stintEvents, compId, payloadHomeTeamId, payloadAwayTeamId, startingLineups);

	return { events, stints };
}
