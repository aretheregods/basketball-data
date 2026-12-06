/**
 * @file provider_event_codes.mjs
 * @description Crosswalks each catalog's stored `event_type` strings into the
 * numeric event codes the possession candidate's rules are written against.
 *
 * The NBA and WNBA catalogs store the numeric codes (`1` made field goal,
 * `2` missed field goal, `3` free throw, `4` rebound, `5` turnover, `6` foul,
 * `7` violation, `8` substitution, `9` timeout, `10` jump ball, `12` period
 * start, `13` period end). The other seven catalogs store the provider's own
 * strings, so `countNbaPossessions` cannot read them without this layer.
 *
 * Every mapping is by meaning, verified against each catalog's own box score by
 * `scripts/audit_provider_event_codes.mjs`; a string that is not a possession
 * event is ignored with its reason rather than mapped to a code the rules would
 * act on. Where the provider states a free-throw attempt ordinal in a form the
 * rules do not read, the description is normalised instead of the ordinal being
 * guessed: EuroLeague writes `(1/2 - N pt)` and the CBA writes Chinese numerals.
 *
 * Nothing here is a re-normalisation of stored rows: it produces an in-memory
 * stream for measurement and never writes a catalog.
 */

/** @type {Readonly<Record<string, number>>} */
export const NUMERIC_EVENT_CODES = Object.freeze({
	MADE_FIELD_GOAL: 1,
	MISSED_FIELD_GOAL: 2,
	FREE_THROW: 3,
	REBOUND: 4,
	TURNOVER: 5,
	FOUL: 6,
	VIOLATION: 7,
	SUBSTITUTION: 8,
	TIMEOUT: 9,
	JUMP_BALL: 10,
	PERIOD_START: 12,
	PERIOD_END: 13,
});

/**
 * @description Provider marker classes that are not NBA codes. NBL's live feed
 * marks the start of each possession with its own row and names the team holding
 * the ball, so the marker travels in the stream under its own class. The
 * possession rules ignore it; the marker count is read from the stream, which is
 * what lets the marker stream score the rejected rebuild.
 * @type {Readonly<Record<string, number>>}
 */
export const PROVIDER_MARKER_CODES = Object.freeze({ POSSESSION_MARKER: 11 });

/**
 * @description A mapping entry. `null` means the row is not a possession event
 * and the reason says why; otherwise the numeric code is given, with a rebound
 * subtype or a made/missed shot result where the code needs one.
 * @typedef {{code: number, subType?: string, shotResult?: string} | {ignored: string}}
 */

/**
 * @description Strings every provider-string catalog shares.
 * @type {Record<string, ReturnType<typeof entry>>}
 */
function entry(code, options = {}) {
	return { code, ...options };
}

/**
 * @description The shared provider vocabulary. A string is only here when its
 * meaning is the same in all seven catalogs; a league-specific meaning is in its
 * own map instead.
 * @type {Record<string, {code?: number, subType?: string, shotResult?: string, ignored?: string}>}
 */
export const SHARED_PROVIDER_EVENT_CODES = Object.freeze({
	'2FGM': entry(NUMERIC_EVENT_CODES.MADE_FIELD_GOAL, { shotResult: 'made' }),
	'3FGM': entry(NUMERIC_EVENT_CODES.MADE_FIELD_GOAL, { shotResult: 'made' }),
	'2FGA': entry(NUMERIC_EVENT_CODES.MISSED_FIELD_GOAL, { shotResult: 'missed' }),
	'3FGA': entry(NUMERIC_EVENT_CODES.MISSED_FIELD_GOAL, { shotResult: 'missed' }),
	'FTM': entry(NUMERIC_EVENT_CODES.FREE_THROW, { shotResult: 'made' }),
	'FTA': entry(NUMERIC_EVENT_CODES.FREE_THROW, { shotResult: 'missed' }),
	'ORB': entry(NUMERIC_EVENT_CODES.REBOUND, { subType: '1' }),
	'DRB': entry(NUMERIC_EVENT_CODES.REBOUND, { subType: '0' }),
	'TOV': entry(NUMERIC_EVENT_CODES.TURNOVER),
	'STL': { ignored: 'A steal is recorded on its own turnover row; a separate steal row is bookkeeping.' },
	'BLK': { ignored: 'A blocked shot is a missed attempt on its own shot row; a separate block row would double-count it.' },
	'AST': { ignored: 'An assist is bookkeeping on a made-shot row.' },
	'AS': { ignored: 'An assist is bookkeeping on a made-shot row.' },
	'ASSIST': { ignored: 'An assist is bookkeeping on a made-shot row.' },
	'assist': { ignored: 'An assist is bookkeeping on a made-shot row.' },
	'TIMEOUT': entry(NUMERIC_EVENT_CODES.TIMEOUT),
	'SUB': entry(NUMERIC_EVENT_CODES.SUBSTITUTION),
	'JUMPBALL': entry(NUMERIC_EVENT_CODES.JUMP_BALL),
	'JUMP_BALL': entry(NUMERIC_EVENT_CODES.JUMP_BALL),
	'FOUL': entry(NUMERIC_EVENT_CODES.FOUL),
});

/**
 * @description League-specific strings. Each one is a provider vocabulary the
 * shared map does not cover, or a string whose meaning differs in that catalog.
 * @type {Record<string, Record<string, {code?: number, subType?: string, shotResult?: string, ignored?: string}>>}
 */
export const LEAGUE_PROVIDER_EVENT_CODES = Object.freeze({
	bleague: {
		'TEAM_OREB': entry(NUMERIC_EVENT_CODES.REBOUND, { subType: '1' }),
		'TEAM_DREB': entry(NUMERIC_EVENT_CODES.REBOUND, { subType: '0' }),
		'TEAM_TURNOVER': entry(NUMERIC_EVENT_CODES.TURNOVER),
		'SUB_IN': entry(NUMERIC_EVENT_CODES.SUBSTITUTION),
		'SUB_OUT': entry(NUMERIC_EVENT_CODES.SUBSTITUTION),
		'PERIOD_START': entry(NUMERIC_EVENT_CODES.PERIOD_START),
		'PERIOD_END': entry(NUMERIC_EVENT_CODES.PERIOD_END),
		'GAME_START': entry(NUMERIC_EVENT_CODES.PERIOD_START),
		'GAME_END': entry(NUMERIC_EVENT_CODES.PERIOD_END),
		'BASKET_COUNT': { ignored: 'A running score row, not an event.' },
		'CLOCK_START': { ignored: 'A running-clock control row, not an event.' },
		'CLOCK_STOP': { ignored: 'A running-clock control row, not an event.' },
		'ACTION_24': { ignored: 'A provider action outside the possession vocabulary.' },
		'ACTION_25': { ignored: 'A provider action outside the possession vocabulary.' },
	},
	nbl: {
		'jumpBall': entry(NUMERIC_EVENT_CODES.JUMP_BALL),
		'jumpball': entry(NUMERIC_EVENT_CODES.JUMP_BALL),
		'timeOut': entry(NUMERIC_EVENT_CODES.TIMEOUT),
		'timeout': entry(NUMERIC_EVENT_CODES.TIMEOUT),
		'period': { code: NUMERIC_EVENT_CODES.PERIOD_START, clockCue: 'start-or-end' },
		'possession': entry(PROVIDER_MARKER_CODES.POSSESSION_MARKER),
		'possessionArrow': { ignored: 'A provider possession-arrow marker, not an event.' },
		'game': { ignored: 'A game-level row, not an event.' },
		'fixture': { ignored: 'A fixture-level row, not an event.' },
		'main': { ignored: 'A provider section header, not an event.' },
		'clock': { ignored: 'A running-clock control row, not an event.' },
		'videoReview': { ignored: 'An officiating review, not a possession event.' },
	},
	euroleague: {
		'O': entry(NUMERIC_EVENT_CODES.REBOUND, { subType: '1' }),
		'D': entry(NUMERIC_EVENT_CODES.REBOUND, { subType: '0' }),
		'TO': entry(NUMERIC_EVENT_CODES.TURNOVER),
		'OF': entry(NUMERIC_EVENT_CODES.FOUL),
		'C': entry(NUMERIC_EVENT_CODES.FOUL),
		'JB': entry(NUMERIC_EVENT_CODES.JUMP_BALL),
		'IN': entry(NUMERIC_EVENT_CODES.SUBSTITUTION),
		'OUT': entry(NUMERIC_EVENT_CODES.SUBSTITUTION),
		'BP': entry(NUMERIC_EVENT_CODES.PERIOD_START),
		'EP': entry(NUMERIC_EVENT_CODES.PERIOD_END),
		'EG': entry(NUMERIC_EVENT_CODES.PERIOD_END),
		'TOUT': entry(NUMERIC_EVENT_CODES.TIMEOUT),
		'TOUT_TV': entry(NUMERIC_EVENT_CODES.TIMEOUT),
		'ST': { ignored: 'A steal is recorded on the turnover row of the same sequence.' },
		'B': { ignored: 'A block is recorded on the missed attempt it alters.' },
		'FV': { ignored: 'A block is recorded on the missed attempt it alters.' },
		'AG': { ignored: 'A rejected shot is recorded on the missed attempt it alters.' },
		'CCH': { ignored: 'A coach challenge, not a possession event.' },
		'RV': { ignored: 'An officiating review, not a possession event.' },
		'CM': { ignored: 'A provider comment row, not an event.' },
		'CMD': { ignored: 'A provider comment row, not an event.' },
		'CMT': { ignored: 'A provider comment row, not an event.' },
		'CMT1': { ignored: 'A provider comment row, not an event.' },
		'CMT2': { ignored: 'A provider comment row, not an event.' },
		'CMTI': { ignored: 'A provider comment row, not an event.' },
		'CMU': { ignored: 'A provider comment row, not an event.' },
		'CMU_DI': { ignored: 'A provider comment row, not an event.' },
		'CMU_FL': { ignored: 'A provider comment row, not an event.' },
	},
	korisliiga: {
		'TIMEOUT': entry(NUMERIC_EVENT_CODES.TIMEOUT),
		'JUMPBALL': entry(NUMERIC_EVENT_CODES.JUMP_BALL),
		'FOUL': entry(NUMERIC_EVENT_CODES.FOUL),
		'VIDEOREVIEW': { ignored: 'An officiating review, not a possession event.' },
	},
	cba: {
		'TIMEOUT': entry(NUMERIC_EVENT_CODES.TIMEOUT),
		'JUMP_BALL': entry(NUMERIC_EVENT_CODES.JUMP_BALL),
		'FOUL': entry(NUMERIC_EVENT_CODES.FOUL),
		'TEAM_REB': entry(NUMERIC_EVENT_CODES.REBOUND, { subType: 'description' }),
	},
	bnxt: {
		'FOUL': entry(NUMERIC_EVENT_CODES.FOUL),
		'FOULON': entry(NUMERIC_EVENT_CODES.FOUL),
		'TIMEOUT': entry(NUMERIC_EVENT_CODES.TIMEOUT),
		'JUMPBALL': entry(NUMERIC_EVENT_CODES.JUMP_BALL),
		'PERIOD': entry(NUMERIC_EVENT_CODES.PERIOD_START, { clockCue: 'start-or-end' }),
		'GAME': { ignored: 'A game-level row, not an event.' },
		'OTHER': { ignored: 'A provider row outside the possession vocabulary.' },
		'HEADCOACHCHALLENGE': { ignored: 'A coach challenge, not a possession event.' },
	},
});

/** @type {Readonly<Record<string, 'euroleague'>>} */
export const EUROPE_SHARED_LEAGUES = Object.freeze({ euroleague: 'euroleague', eurocup: 'euroleague' });

/**
 * @description The provider string the CBA writes its free-throw ordinals in.
 * The feed states `两罚，第一罚命中` (two attempts, first made), so the ordinal is
 * read from the numerals rather than inferred from event order.
 * @type {Readonly<Record<string, string>>}
 */
const CBA_ORDINALS = Object.freeze({
	'第一罚': '1',
	'第二罚': '2',
	'第三罚': '3',
	// `一罚命中` is a one-attempt trip; the longer forms are matched first.
	'一罚': '1',
});

/**
 * @description Reads the CBA's attempt total from its free-throw wording.
 * @param {string} description - Provider description.
 * @returns {string|null} Total attempts, or null when the wording is absent.
 */
function cbaAttemptTotal(description) {
	if (description.includes('三罚')) return '3';
	if (description.includes('两罚')) return '2';
	if (description.includes('一罚')) return '1';
	return null;
}

/**
 * @description Normalises a description so the possession rules can read a
 * stated free-throw attempt ordinal. EuroLeague writes `(1/2 - N pt)` and the CBA
 * writes Chinese numerals; B.League states no ordinal, so its free throws stay
 * without one rather than receiving a guessed order.
 * @param {string} description - Provider description.
 * @param {number} code - Numeric event code.
 * @returns {string} Description in the `n of total` form the rules read, or the
 *   original description when the provider states no ordinal.
 */
export function normaliseProviderDescription(description, code) {
	const text = String(description || '');
	if (code !== NUMERIC_EVENT_CODES.FREE_THROW) return text;
	const slash = text.match(/\((\d+)\s*\/\s*(\d+)/);
	if (slash) return `${text} (${slash[1]} of ${slash[2]})`;
	const total = cbaAttemptTotal(text);
	for (const [marker, attempt] of Object.entries(CBA_ORDINALS)) {
		if (text.includes(marker)) return `${text} (${attempt} of ${total || attempt})`;
	}
	return text;
}

/**
 * @description Reads a stored numeric row (the NBA and WNBA) into the vocabulary
 * the counting rules read. Those feeds state the free-throw result in the
 * description (`MISS …` for a miss) rather than in `shot_result`, so a made free
 * throw is invisible until the text is read; the ordinal (`Free Throw 1 of 2`) is
 * already a count. A rebound's kind is read only when the text states one — the
 * NBA's rows say `X Rebound` with no kind, so it stays unclassified rather than
 * receiving a guessed side.
 * @param {Record<string, unknown>} event - Stored row.
 * @returns {Record<string, unknown>} Row with the rule's vocabulary.
 */
export function normaliseNumericEvent(event) {
	const code = Number(event.event_type);
	if (!Number.isFinite(code)) return event;
	const description = String(event.description || '');
	const normalised = { ...event, event_type: String(Math.trunc(code)) };
	if (code === NUMERIC_EVENT_CODES.FREE_THROW) {
		normalised.shot_result = /^\s*MISS\b/i.test(description) ? 'missed' : 'made';
	}
	if (code === NUMERIC_EVENT_CODES.REBOUND && normalised.sub_type == null) {
		normalised.sub_type = /offensive rebound/i.test(description)
			? 'offensive'
			: /defensive rebound/i.test(description) ? 'defensive' : null;
	}
	return normalised;
}

/**
 * @description Stored event types that end a free-throw trip: a shot, a rebound,
 * a turnover or a period boundary. A substitution, foul, timeout or bookkeeping
 * row between attempts does not end it, because none of them changes which team
 * controls the ball.
 * @type {ReadonlySet<string>}
 */
const FREE_THROW_TRIP_BREAKS = Object.freeze(new Set([
	'2FGM', '3FGM', '2FGA', '3FGA',
	'ORB', 'DRB', 'TEAM_OREB', 'TEAM_DREB',
	'TOV', 'TEAM_TURNOVER',
	'PERIOD_START', 'PERIOD_END', 'GAME_START', 'GAME_END',
]));

/**
 * @description Groups a game's stored events into free-throw trips. A trip is a
 * run of free throws by one team in one period with no possession-ending event
 * between them, which is the only attempt structure the feed itself states.
 * @param {Array<Record<string, unknown>>} events - Stored events in provider order.
 * @returns {Array<{teamId: string, period: number, rows: Array<Record<string, unknown>>}>}
 */
export function freeThrowTrips(events) {
	/** @type {Array<{teamId: string, period: number, rows: Array<Record<string, unknown>>}>} */
	const trips = [];
	/** @type {{teamId: string, period: number, rows: Array<Record<string, unknown>>} | null} */
	let current = null;
	for (const event of events) {
		const type = String(event.event_type == null ? '' : event.event_type).trim();
		const teamId = event.team_id == null ? null : String(event.team_id);
		if ((type === 'FTM' || type === 'FTA') && teamId) {
			const period = Number(event.period);
			if (!current || current.teamId !== teamId || current.period !== period) {
				current = { teamId, period, rows: [] };
				trips.push(current);
			}
			current.rows.push(event);
			continue;
		}
		if (FREE_THROW_TRIP_BREAKS.has(type)) current = null;
	}
	return trips;
}

/**
 * @description Derives the free-throw attempt ordinal from each trip's own
 * consecutive attempts, for a feed that states none. B.League writes every free
 * throw as `#8 クック フリースロー○ (5点)` with no `N of M` and no ordinal column,
 * so the trip is the only evidence and it is read, not guessed from a score or a
 * clock. A trip of one attempt is left unnumbered: the feed states no cause, so
 * it can be an and-one (whose made shot already closed the possession) or a
 * technical free throw (which never changes hands), and charging it would count a
 * possession twice or count one that did not end.
 * @param {Array<Record<string, unknown>>} events - Stored events in provider order.
 * @returns {Array<Record<string, unknown>>} Copies with an `(N of M)` ordinal.
 */
export function withDerivedFreeThrowOrdinals(events) {
	/** @type {Map<Record<string, unknown>, string>} */
	const annotated = new Map();
	for (const trip of freeThrowTrips(events)) {
		if (trip.rows.length < 2) continue;
		trip.rows.forEach((row, index) => {
			const text = String(row.description == null ? '' : row.description);
			// A provider that states its own ordinal keeps it; the derived one is
			// only for a feed that states none.
			if (/(\d+)\s+of\s+(\d+)/i.test(text)) return;
			annotated.set(row, `${text} (${index + 1} of ${trip.rows.length})`);
		});
	}
	if (annotated.size === 0) return events;
	return events.map((event) => (annotated.has(event) ? { ...event, description: annotated.get(event) } : event));
}

/**
 * @description Leagues whose free-throw trips state no attempt ordinal and
 * therefore need the trip's own structure to be read.
 * @type {ReadonlySet<string>}
 */
const FREE_THROW_ORDINAL_DERIVATION_LEAGUES = Object.freeze(new Set(['bleague']));

/**
 * @description Resolves a rebound subtype from the provider's description when
 * the league writes it there instead of in a `sub_type` column.
 * @param {string} description - Provider description.
 * @param {string} subType - Provider sub_type value.
 * @returns {string|null} `'1'` offensive, `'0'` defensive, or null when unknown.
 */
export function providerReboundSubType(description, subType) {
	const text = String(description || '');
	const declared = subType == null ? '' : String(subType);
	if (declared === '1' || declared === '0') return declared;
	if (text.includes('进攻篮板') || /off(?:ensive)? rebound/i.test(text)) return '1';
	if (text.includes('防守篮板') || /def(?:ensive)? rebound/i.test(text)) return '0';
	return null;
}

/**
 * @description Crosswalks one stored event into numeric codes, or returns null
 * with the reason it is not a possession event.
 * @param {Record<string, unknown>} event - Stored event row.
 * @param {string} league - Catalog key.
 * @returns {{event: Record<string, unknown>, numericCode: number, descriptionNormalised: boolean} | {ignored: string}} Result.
 */
export function crosswalkProviderEvent(event, league) {
	const leagueKey = EUROPE_SHARED_LEAGUES[league] || league;
	const eventType = String(event.event_type == null ? '' : event.event_type).trim();
	const map = { ...SHARED_PROVIDER_EVENT_CODES, ...(LEAGUE_PROVIDER_EVENT_CODES[leagueKey] || {}) };
	/** @type {{code?: number, subType?: string, shotResult?: string, ignored?: string, clockCue?: string}} */
	let rule = map[eventType];
	if (!rule && eventType.startsWith('FOUL_')) rule = { code: NUMERIC_EVENT_CODES.FOUL };
	if (!rule) {
		if (/^2FG[MA]$/.test(eventType) || /^3FG[MA]$/.test(eventType)) rule = map[eventType.slice(0, 4)];
	}
	if (!rule) return { ignored: `No mapped meaning for \`${eventType || '(empty)'}\`.` };
	if (rule.ignored) return { ignored: rule.ignored };
	let code = rule.code;
	if (rule.clockCue === 'start-or-end') {
		const clock = String(event.clock == null ? '' : event.clock).trim();
		code = clock === '00:00' || clock === '0:00' ? NUMERIC_EVENT_CODES.PERIOD_END
			: clock === '10:00' || clock === '05:00' ? NUMERIC_EVENT_CODES.PERIOD_START
				: null;
		if (code === null) return { ignored: `A period row at clock \`${clock}\` that does not say start or end.` };
	}
	const description = String(event.description || '');
	// The CBA writes an offensive foul as a foul row (`进攻犯规`) and its box
	// counts it in the turnover column, so it ends a possession. The catalog
	// cannot express that in the event-type map, because the same type is also a
	// defensive foul.
	if (leagueKey === 'cba' && code === NUMERIC_EVENT_CODES.FOUL && description.includes('进攻犯规')) {
		code = NUMERIC_EVENT_CODES.TURNOVER;
	}
	let subType = rule.subType == null ? event.sub_type : rule.subType;
	if (subType === 'description') subType = providerReboundSubType(description, event.sub_type);
	const normalised = normaliseProviderDescription(description, code);
	return {
		event: {
			...event,
			event_type: String(code),
			sub_type: subType == null ? null : String(subType),
			shot_result: rule.shotResult == null ? event.shot_result : rule.shotResult,
			description: normalised,
		},
		numericCode: code,
		descriptionNormalised: normalised !== description,
	};
}

/**
 * @description Drops a rebound the provider states twice at one team, period
 * and clock. The NBL live feed re-emits a rebound with an id-only player and
 * the final payload states it again with the resolved player, so charging both
 * puts two offensive rebounds on one possession-ending miss. The last copy is
 * kept: it is the final payload's row with the resolved player, and the charge
 * itself does not move (a rebound does not end a possession).
 * @param {Array<Record<string, unknown>>} events - Crosswalked numeric events.
 * @returns {Array<Record<string, unknown>>} The same stream without repeats.
 */
export function dedupeRepeatedRebounds(events) {
	/** @type {Map<string, number>} */
	const position = new Map();
	/** @type {Array<Record<string, unknown>>} */
	const kept = [];
	for (const event of events) {
		if (Number(event.event_type) !== NUMERIC_EVENT_CODES.REBOUND) {
			kept.push(event);
			continue;
		}
		const key = [event.team_id, event.period, event.clock, event.sub_type]
			.map((value) => (value == null ? '' : String(value)))
			.join('|');
		const existing = position.get(key);
		if (existing !== undefined) {
			kept[existing] = event;
			continue;
		}
		position.set(key, kept.length);
		kept.push(event);
	}
	return kept;
}

/**
 * @description Crosswalks a whole game's events, keeping provider order.
 * @param {Array<Record<string, unknown>>} events - Stored events in provider order.
 * @param {string} league - Catalog key.
 * @returns {{events: Array<Record<string, unknown>>, ignored: Array<{eventType: string, reason: string}>, ignoredCount: number}} Stream.
 */
export function crosswalkProviderEvents(events, league) {
	/** @type {Array<Record<string, unknown>>} */
	const stream = [];
	/** @type {Array<{eventType: string, reason: string}>} */
	const ignored = [];
	let ignoredCount = 0;
	const leagueKey = EUROPE_SHARED_LEAGUES[league] || league;
	const prepared = FREE_THROW_ORDINAL_DERIVATION_LEAGUES.has(leagueKey)
		? withDerivedFreeThrowOrdinals(events)
		: events;
	for (const event of prepared) {
		const result = crosswalkProviderEvent(event, league);
		if ('ignored' in result) {
			ignoredCount += 1;
			ignored.push({ eventType: String(event.event_type || ''), reason: result.ignored });
			continue;
		}
		stream.push(result.event);
	}
	// Only the NBL feed states a rebound twice; the other catalogs keep every row.
	const deduped = leagueKey === 'nbl' ? dedupeRepeatedRebounds(stream) : stream;
	return { events: deduped, ignored, ignoredCount };
}

/**
 * @description Lists the stored event types a league's catalog carries that the
 * crosswalk neither maps nor ignores.
 * @param {string} league - Catalog key.
 * @param {string[]} eventTypes - Distinct stored event types.
 * @returns {string[]} Unmapped event types.
 */
export function unmappedProviderEventTypes(league, eventTypes) {
	const leagueKey = EUROPE_SHARED_LEAGUES[league] || league;
	const map = { ...SHARED_PROVIDER_EVENT_CODES, ...(LEAGUE_PROVIDER_EVENT_CODES[leagueKey] || {}) };
	return eventTypes
		.map((type) => String(type).trim())
		.filter((type) => !map[type] && !type.startsWith('FOUL_'))
		.sort();
}
