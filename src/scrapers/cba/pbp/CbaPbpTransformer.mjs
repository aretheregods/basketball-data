/**
 * @file CbaPbpTransformer.mjs
 * @description League-owned transformer that turns official CBA data-server
 * `schedule-eventses/filterPage` rows into `game_play_by_play` and `game_stints` records.
 *
 * Feed semantics (decoded from the official payloads):
 * - Rows carry a Chinese textual play (`textualFormat`), a period clock split across
 *   `minutes`/`seconds` (FIBA 10-minute quarters, 5-minute overtimes), a running
 *   `homeScore`/`visitorScore` and `quarterNum` (1-4 regulation, 5+ overtime).
 * - The running scores are occasionally corrected (they dip and are restored later), so the
 *   transformer carries them forward per row instead of deriving them from segment points.
 * - `type` (1=home, 2=away) is the side of `playerCNNames[0]`, the row's primary actor.
 *   Secondary actors (rebounder, assister, steal victim) may be on either side, so every
 *   player is resolved through the roster map built from the payload's `players` array.
 * - Rows carry no player IDs and never record starting-lineup entry substitutions. The
 *   `players` array (from `schedule-other-data`) supplies `cnAlias` -> `playerId`, but its
 *   `gameStart` field is a season-level roster flag (6-15 players per side), NOT a per-game
 *   starter flag. Period-start lineups therefore come from the box score (`start_position`
 *   derived from its own per-game `gameStart`, exactly 5 per side) and are injected by the
 *   caller as a `lineupContext`. Without a valid 5-per-side context the caller drops stints.
 * - One row can describe several atomic actions (`X跳投，被Y盖掉，Z获得防守篮板`), so each row
 *   splits into ordered segments and `event_id` is `<gameId>_<rowIndex>_<segmentIndex>`.
 * - `playerScore`/`playerFouls`/`distance` are always null: shot coordinates and distance
 *   are never available, so `loc_x`/`loc_y`/`shot_distance` stay null.
 * - Team rebounds credit a team name (`辽宁本钢队获得防守篮板`) that is absent from the roster;
 *   the shooter's side comes from `type`, an offensive team rebound stays with that side and
 *   a defensive one belongs to the other.
 *
 * Stints follow the B.League single-pass machine: lineups are seeded from the starters, a
 * stint closes on a period boundary, on the first row of a substitution run (so lineups
 * snapshot *before* the change applies) and at EOF, and a stint is only emitted when it
 * held a play or a non-empty lineup.
 *
 * Clock anchoring: the feed's first row of a period is the first *event*, not 10:00, and its
 * last row is the last event, not 0:00. The clock between the period boundary and those
 * rows is still live game time, and the feed records no substitution in it, so the adjacent
 * stint owns it: a period's first stint opens at the period's full length (10:00 regulation,
 * 5:00 overtime) and its last stint closes at 0:00. Leaving those edges out measured a
 * median 2,343 of 2,400 regulation seconds and blocked the exposure gate.
 */

/**
 * @description One atomic action parsed out of a CBA PBP text row.
 * @typedef {Object} CbaPbpSegment
 * @property {string} action - Event action key (e.g. `2FGM`, `STL`)
 * @property {string|null} player - Chinese player name of the primary actor
 * @property {string|null} secondary - Secondary player (assister/blocker/victim)
 */

/**
 * @description Administrative event types (substitutions, timeouts and the opening tip).
 * They may open or extend a stint but never count toward its possession estimate.
 * @type {ReadonlySet<string>}
 */
export const CBA_ADMIN_EVENT_TYPES = Object.freeze(new Set(['SUB', 'TIMEOUT', 'JUMP_BALL']));

/** @type {ReadonlySet<string>} Event types whose segments move the scoreboard */
const MADE_SHOT_TYPES = Object.freeze(new Set(['2FGM', '3FGM', 'FTM']));

/** @type {ReadonlySet<string>} Event types counted as a field goal attempt in the possession estimate */
const POSSESSION_FGA_TYPES = Object.freeze(new Set(['2FGA', '3FGA', '2FGM', '3FGM']));

/** @type {ReadonlySet<string>} Event types counted as a free throw attempt in the possession estimate */
const POSSESSION_FTA_TYPES = Object.freeze(new Set(['FTA', 'FTM']));

/**
 * @description Classifies a shot clause into a made/miss attempt segment.
 * @param {string} shooter - Chinese shooter name
 * @param {string} rest - Shot clause text following the shooter name
 * @returns {CbaPbpSegment[]} Single-element array holding the shot segment
 */
function shot(shooter, rest) {
	// Lazy name capture can absorb a leading `三分` (e.g. `武子涵三分` + `跳投`) when
	// the verb alternation doesn't anchor it; strip it so the name stays clean.
	const name = shooter.endsWith('三分') ? shooter.slice(0, -2) : shooter;
	const three = rest.includes('三分') || shooter.endsWith('三分');
	// `盖掉` (blocked), `扣飞` (dunked over the rim) and `不中`/`未中`/`偏出` are misses
	// even when the row never spells out a miss verb.
	const miss = rest.includes('不中') || rest.includes('未中') || rest.includes('偏出')
		|| rest.includes('盖掉') || rest.includes('扣飞');
	const made = !miss;
	return [{ action: `${three ? 3 : 2}FG${made ? 'M' : 'A'}`, player: name, secondary: null }];
}

/**
 * @description Resolves an extracted name candidate against the row's known player names.
 * Shot/foul modifiers can be absorbed into the candidate by lazy regex matching, either
 * before the name (`后撤步约翰逊`) or after it (`约翰逊后撤步`). The row's `playerCNNames`
 * lets us recover the true name by prefix or suffix match, preferring the longest match.
 * @param {string} candidate - Name extracted from the text
 * @param {string[]} knownNames - `playerCNNames` for the row (may be empty)
 * @returns {string} Resolved name (candidate when no better match exists)
 */
function resolveName(candidate, knownNames) {
	if (!candidate || !knownNames || knownNames.length === 0) return candidate;
	if (knownNames.includes(candidate)) return candidate;
	let best = '';
	for (const n of knownNames) {
		if (n.length <= best.length) continue;
		if (candidate.startsWith(n) || candidate.endsWith(n)) best = n;
	}
	return best || candidate;
}

/**
 * @description Classifies one CBA PBP textual description into ordered atomic segments.
 * @param {string} text - `textualFormat` value from the events feed
 * @param {string[]} [knownNames] - Row's `playerCNNames` used to resolve name candidates
 * @returns {CbaPbpSegment[]} Ordered action segments (may be empty when unmatched)
 */
export function classifyCbaText(text, knownNames = []) {
	const segs = classifyCbaTextRaw(text);
	for (const s of segs) {
		s.player = resolveName(s.player, knownNames);
		s.secondary = resolveName(s.secondary, knownNames);
	}
	return segs;
}

/**
 * @description Raw classifier: matches the textual description against the known CBA
 * play-by-play grammar without name resolution. Grammar order matters — free throws anchor
 * their name on the comma after `两罚`/`三罚`, fouls are checked before standalone shots
 * because foul text can contain `投篮`, and compound shot/rebound rows are split here.
 * @param {string} text - `textualFormat` value from the events feed
 * @returns {CbaPbpSegment[]} Ordered action segments (empty when unmatched)
 */
function classifyCbaTextRaw(text) {
	const t = String(text || '').trim();
	if (!t) return [];

	// Substitution: `TEAM队换人，X换下了Y`
	let m = t.match(/^(.+?)队换人，(.+?)换下了(.+)$/);
	if (m) return [{ action: 'SUB', player: m[2], secondary: m[3] }];

	// Timeout: `TEAM常规暂停` / `TEAM暂停`
	if (t.includes('暂停')) return [{ action: 'TIMEOUT', player: null, secondary: null }];

	// Jump ball: `X和Y跳球，TEAM得到球权`
	if (t.includes('跳球')) return [{ action: 'JUMP_BALL', player: null, secondary: null }];

	// Free throw: `X两罚，第一罚命中` / `X三罚，第三罚不中，Y获得防守篮板`
	// The comma after 两罚/三罚 anchors the name so it can't swallow the ordinal.
	m = t.match(/^(.+?)(两罚|三罚)，(第一罚|第二罚|第三罚)(命中|不中)(.*)$/);
	if (m) {
		const [, shooter, , , result, tail] = m;
		const segs = [{ action: result === '命中' ? 'FTM' : 'FTA', player: shooter, secondary: null }];
		const ast = tail.match(/，(.+?)的助攻$/);
		const reb = tail.match(/，(.+?)(?:获得|抢到)(防守|进攻)篮板$/);
		if (ast) segs.push({ action: 'AST', player: ast[1], secondary: shooter });
		if (reb) segs.push({ action: reb[2] === '进攻' ? 'ORB' : 'DRB', player: reb[1], secondary: null });
		return segs;
	}

	// Single free throw: `X一罚命中`
	m = t.match(/^(.+?)一罚(命中|不中)(.*)$/);
	if (m) {
		const [, shooter, result, tail] = m;
		const segs = [{ action: result === '命中' ? 'FTM' : 'FTA', player: shooter, secondary: null }];
		const reb = tail.match(/，(.+?)(?:获得|抢到)(防守|进攻)篮板$/);
		if (reb) segs.push({ action: reb[2] === '进攻' ? 'ORB' : 'DRB', player: reb[1], secondary: null });
		return segs;
	}

	// Penalty free throw: `技术犯规罚球，X罚球命中` / `恶意犯规罚球，X罚球不中`
	m = t.match(/^.+?罚球，(.+?)罚球(命中|不中)$/);
	if (m) return [{ action: m[2] === '命中' ? 'FTM' : 'FTA', player: m[1], secondary: null }];

	// Turnover + steal: `X失误，被Y断下`
	m = t.match(/^(.+?)失误，被(.+?)断下$/);
	if (m) return [
		{ action: 'TOV', player: m[1], secondary: null },
		{ action: 'STL', player: m[2], secondary: m[1] },
	];

	// Turnover followed by a violation suffix: `X失误，3秒违例` / `TEAM队失误，5秒违例`
	m = t.match(/^(.+?)失误，(?:3|5|8|24)秒违例$/);
	if (m) return [{ action: 'TOV', player: m[1], secondary: null }];

	// Turnover on boundary violation: `X失误，踩线`
	m = t.match(/^(.+?)失误，踩线$/);
	if (m) return [{ action: 'TOV', player: m[1], secondary: null }];

	// Team violation without a player: `TEAM队24秒违例`
	m = t.match(/^(.+?队)(?:3|5|8|24)秒违例$/);
	if (m) return [{ action: 'TOV', player: m[1], secondary: null }];

	// Player violation: `X24秒违例` / `X3秒违例` / `X过半场违例` / `X违例`.
	// The specific suffixes must precede the bare `违例` so the lazy name stops before
	// the clock (`黄荣奇24秒违例` -> `黄荣奇`, never `黄`).
	m = t.match(/^(.+?)(?:3秒违例|5秒违例|8秒违例|24秒违例|三秒违例|五秒违例|八秒违例|过半场违例|脚踢球违例|干扰球违例|违例)$/);
	if (m) return [{ action: 'TOV', player: m[1], secondary: null }];

	// Turnover variants: `X传球失误` / `X回场失误` / `X走步` / `X二次运球` / `X失误`
	m = t.match(/^(.+?)(?:传球失误|回场失误|走步|二次运球|失误)$/);
	if (m) return [{ action: 'TOV', player: m[1], secondary: null }];

	// Made shot with assist: `X接到Y的助攻，...得分` / `Y助攻X灌篮得分`
	m = t.match(/^(.+?)接到(.+?)的助攻，(.+)$/);
	if (m) return [...shot(m[1], m[3]), { action: 'AST', player: m[2], secondary: m[1] }];
	m = t.match(/^(.+?)助攻(.+)$/);
	if (m) {
		const assister = m[1];
		const rest = m[2];
		const sm = rest.match(/^(.+?)(灌篮|带球上篮|跳投|补篮|扣篮|抛投|上篮|勾手|三分.*)/);
		if (sm) return [...shot(sm[1], rest), { action: 'AST', player: assister, secondary: sm[1] }];
	}

	// Compound: shot (+block) + rebound — `X跳投，被Y盖掉，Z获得防守篮板`
	m = t.match(/^(.+?)(三分跳投|三分投篮|带球上篮|突破上篮|跳投|上篮|投篮|灌篮|扣篮|补篮|抛投|勾手)([^，]*)(?:，被(.+?)盖掉)?，(.+?)(?:获得|抢到)(防守|进攻)篮板$/);
	if (m) {
		const [, shooter, verb, rest, blocker, rebby, side] = m;
		const segs = shot(shooter, verb + rest + '不中');
		if (blocker) segs.push({ action: 'BLK', player: blocker, secondary: shooter });
		segs.push({ action: side === '进攻' ? 'ORB' : 'DRB', player: rebby, secondary: null });
		return segs;
	}

	// Compound: shot + rebound (no block) — `X带球上篮不中，Y获得防守篮板`
	m = t.match(/^(.+?)(三分跳投|三分投篮|带球上篮|突破上篮|跳投|上篮|投篮|灌篮|扣篮|补篮|抛投|勾手)([^，]*不中|[^，]*未中)，(.+?)(?:获得|抢到)(防守|进攻)篮板$/);
	if (m) {
		const [, shooter, verb, rest, rebby, side] = m;
		return [
			...shot(shooter, verb + rest),
			{ action: side === '进攻' ? 'ORB' : 'DRB', player: rebby, secondary: null },
		];
	}

	// Team rebound only: `TEAM获得防守篮板`
	m = t.match(/^(.+?队)(?:获得|抢到)(防守|进攻)篮板$/);
	if (m) return [{ action: 'TEAM_REB', player: null, secondary: null }];

	// Lone player rebound
	m = t.match(/^(.+?)(?:获得|抢到)(防守|进攻)篮板$/);
	if (m) return [{ action: m[2] === '进攻' ? 'ORB' : 'DRB', player: m[1], secondary: null }];

	// Foul forms — checked before standalone shot because foul text can contain `投篮`
	m = t.match(/^(.+?)(个人犯规|在对方投篮时犯规|进攻犯规|技术犯规|违体犯规|违反体育道德犯规|破坏性犯规|掷球入界犯规|假摔|恶意犯规|两次犯规|犯满离场|取消比赛资格)(?:\s*\((.+?)造成了犯规\))?$/);
	if (m) return [{ action: 'FOUL', player: m[1], secondary: m[3] || null }];

	// Fallback: a truncated/malformed parenthetical must still classify as a foul. Without
	// this, the standalone shot regex would read `在对方投篮时犯规` as a made shot.
	if (t.includes('犯规')) {
		const fm = t.match(/^(.+?)(?:个人犯规|在对方投篮时犯规|进攻犯规|技术犯规|违体犯规|违反体育道德犯规|破坏性犯规|掷球入界犯规|假摔|恶意犯规|两次犯规|犯满离场|取消比赛资格)/);
		return [{ action: 'FOUL', player: fm ? fm[1] : null, secondary: null }];
	}

	// Standalone shot (made or missed) — `X带球上篮得分` / `X跳投，命中得分` / `X三分跳投不中` /
	// `X扣飞` (a missed dunk that never touches the rim)
	m = t.match(/^(.+?)(带球上篮|突破上篮|补篮|灌篮|扣篮|扣飞|抛投|勾手|跳投|上篮|投篮|三分跳投|三分投篮)(.*)$/);
	if (m) return shot(m[1], m[2] + m[3]);

	return [];
}

/**
 * @description Converts the feed's split period clock (`minutes`/`seconds`) into seconds
 * remaining in the period. Non-numeric input resolves to 0 so a malformed clock can never
 * crash a transformation run.
 * @param {number|string|null|undefined} minutes - Whole minutes remaining (e.g. 9)
 * @param {number|string|null|undefined} seconds - Remaining seconds (e.g. 45)
 * @returns {number} Seconds remaining in the current period (e.g. 9:45 -> 585)
 */
export function parseCbaClockToSeconds(minutes, seconds) {
	const mins = Number(minutes);
	const secs = Number(seconds);
	const safeMins = Number.isFinite(mins) ? mins : 0;
	const safeSecs = Number.isFinite(secs) ? secs : 0;
	return Number((safeMins * 60 + safeSecs).toFixed(2));
}

/**
 * @description Formats the feed's split period clock as a `M:SS` / `MM:SS` string that mirrors
 * the other FIBA leagues' `clock` column (e.g. 9 -> '9:45', 0 -> '0:19').
 * @param {number|string|null|undefined} minutes - Whole minutes remaining
 * @param {number|string|null|undefined} seconds - Remaining seconds
 * @returns {string} Clock string (e.g. '10:00', '0:19')
 */
export function formatCbaClock(minutes, seconds) {
	const mins = Number(minutes);
	const secs = Number(seconds);
	const safeMins = Number.isFinite(mins) ? Math.max(0, Math.floor(mins)) : 0;
	const safeSecs = Number.isFinite(secs) ? Math.max(0, Math.min(59, Math.floor(secs))) : 0;
	return `${safeMins}:${String(safeSecs).padStart(2, '0')}`;
}

/**
 * @description Converts period-local seconds remaining into game seconds remaining using the
 * NBL/FIBA convention: regulation periods (1-4) count down from 2400s, overtimes report
 * their own period clock (an OT starting 5:00 remaining reports 300).
 * @param {number} period - Period number (1-4 regulation, 5+ overtime)
 * @param {number} secondsInPeriod - Seconds remaining inside the period
 * @returns {number} Game seconds remaining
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
 * @description Open stint accumulator tracked during the single transformation pass.
 * @typedef {Object} CbaOpenStint
 * @property {number} period - Period the stint belongs to
 * @property {string} startClock - Clock string when the stint opened
 * @property {number} startSecs - Seconds remaining in period when the stint opened
 * @property {number} startHome - Home score before the stint's first row applied
 * @property {number} startAway - Away score before the stint's first row applied
 * @property {number} fga - Field goal attempts (makes included) inside the stint
 * @property {number} fta - Free throw attempts (makes included) inside the stint
 * @property {number} oreb - Offensive rebounds inside the stint
 * @property {number} tov - Turnovers inside the stint
 * @property {boolean} hasPlay - True once a non-administrative segment was seen in the stint
 */

/**
 * @description Normalizes spacing and middle-dot variants for suffix-only roster matching.
 * @param {string} name - Provider actor or roster alias
 * @returns {string} Name with punctuation and spacing removed
 */
function normalizeCbaPlayerName(name) {
	return String(name).normalize('NFKC').replace(/[\s·・•]/gu, '');
}

/**
 * @description Resolves a feed actor against the game roster. Exact aliases take precedence.
 * A full event name may resolve to a shorter roster alias only when that alias is unique on
 * the expected side (or unique across both sides when no side is known).
 * @param {string|null} name - Event actor name
 * @param {'home'|'away'|null} preferredSide - Side implied by the row or paired substitution
 * @param {Map<string, Array<{side: 'home'|'away', playerId: string|null}>>} playerInfo - Roster aliases
 * @param {boolean} allowSuffixMatch - Whether this name was explicitly present in provider actor names
 * @returns {{side: 'home'|'away', playerId: string|null}|null} Resolved roster entry
 */
export function resolveCbaRosterPlayer(name, preferredSide, playerInfo, allowSuffixMatch = false) {
	if (!name) return null;
	const uniqueForSide = (entries) => {
		const eligible = preferredSide ? entries.filter((entry) => entry.side === preferredSide) : entries;
		const unique = new Map(eligible.map((entry) => [`${entry.side}:${entry.playerId ?? ''}`, entry]));
		return unique.size === 1 ? [...unique.values()][0] : null;
	};

	const exact = playerInfo.get(name) ?? [];
	const exactMatch = uniqueForSide(exact);
	if (exactMatch) return exactMatch;
	if (exact.length > 0 || !allowSuffixMatch) return null;

	const normalizedName = normalizeCbaPlayerName(name);
	const suffixEntries = [];
	for (const [alias, entries] of playerInfo) {
		const normalizedAlias = normalizeCbaPlayerName(alias);
		if (!normalizedAlias || normalizedAlias === normalizedName || !normalizedName.endsWith(normalizedAlias)) continue;
		suffixEntries.push(...entries);
	}
	return suffixEntries.length > 0 ? uniqueForSide(suffixEntries) : null;
}

/**
 * @description Resolves which scoreboard side acted on a segment. Roster lookup is
 * authoritative; team-name rebounds fall back to the shooter's side (`type`) with offensive
 * rebounds staying put and defensive rebounds flipping; unknown players only resolve when
 * they are the row's primary actor.
 * @param {CbaPbpSegment} seg - Classified segment
 * @param {Record<string, any>} row - Raw feed row
 * @param {'home'|'away'} rowTypeSide - Side of `playerCNNames[0]` (row `type` 1/2)
 * @param {Map<string, Array<{side: 'home'|'away', playerId: string|null}>>} playerInfo - Roster alias index
 * @returns {'home'|'away'|null} Scoreboard side, or null when it cannot be resolved
 */
function resolveSegmentSide(seg, row, rowTypeSide, playerInfo) {
	if (!seg.player) return rowTypeSide;

	const primary = Array.isArray(row.playerCNNames) && row.playerCNNames.length > 0
		? String(row.playerCNNames[0]) : null;
	const knownNames = Array.isArray(row.playerCNNames) ? row.playerCNNames.map(String) : [];
	const preferredSide = primary === seg.player ? rowTypeSide : null;
	const info = resolveCbaRosterPlayer(seg.player, preferredSide, playerInfo, knownNames.includes(seg.player));
	if (info) return info.side;

	// Team rebound rows credit a team name (`辽宁本钢队获得防守篮板`) that never appears in the
	// roster. The row's `type` side is the shooter's side: an offensive team rebound stays
	// with that side, a defensive one belongs to the other.
	if (seg.player.endsWith('队')) {
		if (seg.action === 'ORB') return rowTypeSide;
		if (seg.action === 'DRB') return rowTypeSide === 'home' ? 'away' : 'home';
		return null;
	}

	// Unknown player: only the row's primary actor may fall back to `type`.
	return primary === seg.player ? rowTypeSide : null;
}

/**
 * @description Applies one substitution to an on-court five only when it describes a real
 * change: the leaving player is on court and the entering player is not. The feed repeats
 * "player in for player" rows after the substitution already happened and mis-orders others,
 * so a row that fails this test cannot describe a change of five.
 * @param {Set<string>} onCourt - Five on court, mutated in place when the row applies
 * @param {[string|null, string|null]} swap - `[entering, leaving]` player ids
 * @returns {boolean} Whether the substitution applied
 */
export function applyCbaSubstitution(onCourt, swap) {
	const inId = swap?.[0] !== undefined && swap?.[0] !== null ? String(swap[0]) : '';
	const outId = swap?.[1] !== undefined && swap?.[1] !== null ? String(swap[1]) : '';
	if (!inId || !outId || inId === outId) return false;
	if (onCourt.has(inId) || !onCourt.has(outId)) return false;
	onCourt.delete(outId);
	onCourt.add(inId);
	return true;
}

/**
 * @description Detects the period breaks whose substitution row the official feed deletes.
 * The unfiltered `/schedule-eventses/list` payload keeps `sequenceNum`, and its numbering
 * skips exactly one row at every period break, so a non-unit gap between a `<period>结束`
 * row and the next period's `<period>开始` row is the deleted substitution row. Payloads
 * without `sequenceNum` (`filterPage`) expose no sequence and detect nothing.
 * @param {Array<Record<string, any>>} rows - Raw feed rows
 * @returns {Array<{period: number, sequence: number, missing: number}>} Deleted break rows
 */
/**
 * @description Normalizes an unfiltered `/schedule-eventses/list` row to the `filterPage`
 * shape the transformer consumes. The rich feed spells the actors as `playerCNName1..3` and
 * omits `type`; the side comes from the row's numeric `teamID1`, which is exact for a
 * substitution and otherwise follows the feed's primary actor.
 * @param {Record<string, any>} row - `list` feed row
 * @param {{homeTeamId?: string|null, awayTeamId?: string|null}} [teams={}] - Box-score team ids
 * @returns {Record<string, any>} Row in the `filterPage` shape
 */
export function normalizeCbaListRow(row, teams = {}) {
	const names = [row.playerCNName1, row.playerCNName2, row.playerCNName3]
		.filter(name => name !== null && name !== undefined && String(name).trim() !== '')
		.map(String);
	const home = teams.homeTeamId !== null && teams.homeTeamId !== undefined ? String(teams.homeTeamId) : '';
	const away = teams.awayTeamId !== null && teams.awayTeamId !== undefined ? String(teams.awayTeamId) : '';
	const teamId = row.teamID1 !== null && row.teamID1 !== undefined ? String(row.teamID1) : '';
	return { ...row, playerCNNames: names, type: away && teamId === away ? 2 : 1 };
}

/**
 * @description Builds roster alias entries from the unfiltered `/schedule-eventses/list`
 * rows. That feed carries actor IDs and team IDs even when the separate roster endpoint is
 * unavailable, so each actor contributes its full name and short alias. Team rows (ID 0)
 * and IDs outside the game's two teams are skipped rather than guessed.
 * @param {Array<Record<string, any>>} rows - List feed rows, normalized or raw
 * @param {string|null} homeTeamId - Home box-score team ID
 * @param {string|null} awayTeamId - Away box-score team ID
 * @returns {Array<{playerId: string, cnAlias: string, gameStart: number, side: 'home'|'away'}>} Roster entries
 */
export function cbaPlayersFromListRows(rows, homeTeamId, awayTeamId) {
	const home = homeTeamId !== null && homeTeamId !== undefined ? String(homeTeamId) : '';
	const away = awayTeamId !== null && awayTeamId !== undefined ? String(awayTeamId) : '';
	const players = [];
	const seen = new Set();
	for (const row of Array.isArray(rows) ? rows : []) {
		if (!row || typeof row !== 'object') continue;
		for (const index of [1, 2, 3]) {
			const playerId = row[`playerID${index}`];
			if (playerId === null || playerId === undefined || Number(playerId) === 0) continue;
			const name = row[`playerCNName${index}`] || row[`playerCNAlias${index}`];
			if (name === null || name === undefined || String(name).trim() === '') continue;
			const teamId = row[`teamID${index}`] !== null && row[`teamID${index}`] !== undefined
				? String(row[`teamID${index}`]) : '';
			const side = teamId === away ? 'away' : teamId === home ? 'home' : null;
			if (!side) continue;
			const alias = row[`playerCNAlias${index}`] || name;
			for (const candidate of new Set([String(name), String(alias)])) {
				const key = `${side}:${String(playerId)}:${candidate}`;
				if (seen.has(key)) continue;
				seen.add(key);
				players.push({ playerId: String(playerId), cnAlias: candidate, gameStart: 0, side });
			}
		}
	}
	return players;
}

export function detectCbaDeletedBreakRows(rows) {
	const sorted = (Array.isArray(rows) ? rows : [])
		.filter(row => row && Number.isFinite(Number(row.sequenceNum)))
		.sort((a, b) => Number(a.sequenceNum) - Number(b.sequenceNum));
	const deleted = [];
	for (let index = 1; index < sorted.length; index++) {
		const previous = sorted[index - 1];
		const next = sorted[index];
		const gap = Number(next.sequenceNum) - Number(previous.sequenceNum);
		if (gap <= 1) continue;
		const ended = /第(\d+)节结束/.exec(String(previous.textualFormat ?? ''));
		const started = /第(\d+)节开始/.exec(String(next.textualFormat ?? ''));
		if (!ended || !started || Number(started[1]) !== Number(ended[1]) + 1) continue;
		deleted.push({ period: Number(ended[1]), sequence: Number(previous.sequenceNum), missing: gap - 1 });
	}
	return deleted;
}

/**
 * @description Yields every k-sized combination of `values` in lexicographic index order.
 * @param {string[]} values - Candidate player ids
 * @param {number} k - Combination size
 * @returns {Generator<string[]>} Combinations
 */
function* kCombinations(values, k) {
	const indices = Array.from({ length: k }, (_, i) => i);
	if (k > values.length) return;
	while (true) {
		yield indices.map((i) => values[i]);
		let i = k - 1;
		while (i >= 0 && indices[i] === i + values.length - k) i--;
		if (i < 0) return;
		indices[i]++;
		for (let j = i + 1; j < k; j++) indices[j] = indices[j - 1] + 1;
	}
}

/**
 * @description Counts the players that differ between two five-player lineups.
 * @param {Set<string>} a - First lineup
 * @param {Set<string>} b - Second lineup
 * @returns {number} Number of players present in exactly one lineup
 */
function lineupDistance(a, b) {
	let distance = 0;
	for (const playerId of a) if (!b.has(playerId)) distance++;
	for (const playerId of b) if (!a.has(playerId)) distance++;
	return distance;
}

/**
 * @description Derives one period-start five from that period's own substitution log.
 *
 * The CBA feed never records the substitutions made during a period break, so carrying the
 * previous period's five into the next period drifts as soon as a team changes lineup at the
 * break (measured: 8 broken rows across 120 first quarters versus 1,330 across quarters 2-4).
 * A period's own subs do, however, constrain its start five: replaying them from a candidate
 * set must always remove an on-court player and add an absent one. Only a start five that is
 * uniquely determined is returned — either the single valid set, or the single valid set
 * closest to the carried lineup. Ambiguous or inconsistent periods return null and the caller
 * keeps the carried lineup instead of inventing one.
 *
 * @param {Array<[string, string]>} swaps - Ordered `[inId, outId]` substitutions in the period
 * @param {Set<string>} previousLineup - Five carried into the period (used as the tie-break)
 * @param {string[]} candidates - Player ids that recorded a box-score row for that side
 * @returns {string[]|null} Derived five, or null when no unique start five exists
 */
export function deriveCbaPeriodStartLineup(swaps, previousLineup, candidates) {
	if (!Array.isArray(swaps) || swaps.length === 0) return null;
	const pool = [...new Set([...candidates, ...swaps.flat()])];
	if (pool.length < 5) return null;

	// A candidate that replays the log with no skipped rows wins over one that needs a row
	// reduced; among equals, the least change from the carried five wins. A tie on both is
	// unresolvable and yields null.
	/** @type {Array<{candidate: string[], dropped: number, distance: number}>} */
	const fits = [];
	for (const candidate of kCombinations(pool, 5)) {
		const lineup = new Set(candidate);
		let dropped = 0;
		for (const [inId, outId] of swaps) {
			if (!lineup.has(outId) || lineup.has(inId)) { dropped++; continue; }
			lineup.delete(outId);
			lineup.add(inId);
		}
		fits.push({ candidate, dropped, distance: lineupDistance(new Set(candidate), previousLineup) });
	}
	if (fits.length === 0) return null;
	fits.sort((a, b) => a.dropped - b.dropped || a.distance - b.distance);
	if (fits.length > 1 && fits[0].dropped === fits[1].dropped && fits[0].distance === fits[1].distance) return null;
	return fits[0].candidate;
}

/** Seconds tolerance when matching a simulated period-start five's upTime to the box score. */
const CBA_UP_TIME_TOLERANCE_SECONDS = 5;
/** Points tolerance when matching a simulated period-start five's plus/minus to the box score. */
const CBA_PLUS_MINUS_TOLERANCE = 2;

/**
 * @description Replays one period for one side from a candidate start five.
 * @param {string[]} startIds - Candidate five on court at the period tip
 * @param {Array<Record<string, any>>} events - Chronological sub/score events for the period
 * @param {number} periodLength - Period length in seconds (600 regulation, 300 overtime)
 * @param {'home'|'away'} side - Side being simulated
 * @param {Map<string, number>} index - Player id to local array slot
 * @returns {{seconds: Int32Array, points: Int32Array, dropped: Array<{rowIndex: number, segIndex: number}>}|null}
 * Simulated vectors, or null when a clock runs backwards. A sub row that cannot apply to the
 * five is reduced (skipped and recorded) instead of rejecting the candidate: the feed repeats
 * and mis-orders some "player in for player" rows, and the box targets still constrain the five.
 */
function simulateCbaPeriodStart(startIds, events, periodLength, side, index) {
	const seconds = new Int32Array(index.size);
	const points = new Int32Array(index.size);
	const lineup = new Set(startIds);
	let clock = periodLength;
	/** @type {Array<{rowIndex: number, segIndex: number}>} */
	const dropped = [];
	for (const event of events) {
		const elapsed = clock - event.secs;
		if (elapsed < 0) return null;
		for (const id of lineup) seconds[index.get(id)] += elapsed;
		clock = event.secs;
		if (event.kind === 'sub') {
			if (event.side !== side) continue;
			if (!lineup.has(event.outId) || lineup.has(event.inId)) {
				dropped.push({ rowIndex: event.rowIndex, segIndex: event.segIndex });
				continue;
			}
			lineup.delete(event.outId);
			lineup.add(event.inId);
			continue;
		}
		const own = side === 'home' ? event.homeDelta : event.awayDelta;
		const opp = side === 'home' ? event.awayDelta : event.homeDelta;
		for (const id of lineup) points[index.get(id)] += own - opp;
	}
	for (const id of lineup) seconds[index.get(id)] += clock;
	return { seconds, points, dropped };
}

/**
 * @description Counts up to two period-start assignments (one five per period) whose simulated
 * upTime and plus/minus match the box score within tolerance.
	 * @param {Array<Array<{start: string[], seconds: Int32Array, points: Int32Array, dropped: Array<{rowIndex: number, segIndex: number}>}>>} periodCandidates - Candidates per period
 * @param {Int32Array} targetSeconds - Remaining upTime per player after fixed periods
 * @param {Int32Array} targetPoints - Remaining plus/minus per player after fixed periods
 * @param {number} toleranceSeconds - Per-player seconds tolerance
 * @param {number} tolerancePoints - Per-player points tolerance
 * @returns {{count: number, starts: string[][][]}} Total solutions (capped at 2) and sampled assignments
 */
function solveCbaPeriodStarts(periodCandidates, targetSeconds, targetPoints, toleranceSeconds, tolerancePoints) {
	const periodCount = periodCandidates.length;
	const playerCount = targetSeconds.length;
	if (periodCount === 0) {
		const zero = targetSeconds.every((value) => value === 0)
			&& targetPoints.every((value) => value === 0);
		return { count: zero ? 1 : 0, starts: [] };
	}
	// Suffix bounds on the seconds vector prune the search: a partial assignment that cannot
	// reach the remaining seconds with any completion is abandoned before enumerating it.
	const minSeconds = Array.from({ length: periodCount + 1 }, () => new Int32Array(playerCount));
	const maxSeconds = Array.from({ length: periodCount + 1 }, () => new Int32Array(playerCount));
	for (let i = periodCount - 1; i >= 0; i--) {
		for (let k = 0; k < playerCount; k++) {
			let low = Infinity;
			let high = -Infinity;
			for (const candidate of periodCandidates[i]) {
				if (candidate.seconds[k] < low) low = candidate.seconds[k];
				if (candidate.seconds[k] > high) high = candidate.seconds[k];
			}
			minSeconds[i][k] = minSeconds[i + 1][k] + (low === Infinity ? 0 : low);
			maxSeconds[i][k] = maxSeconds[i + 1][k] + (high === -Infinity ? 0 : high);
		}
	}
	let count = 0;
	const starts = [];
	const chosen = [];
	const visit = (i, remainingSeconds, remainingPoints) => {
		if (count >= 2) return;
		if (i === periodCount) {
			if (remainingSeconds.every((value) => Math.abs(value) <= toleranceSeconds)
				&& remainingPoints.every((value) => Math.abs(value) <= tolerancePoints)) {
				count++;
				if (starts.length < 2) starts.push(chosen.slice());
			}
			return;
		}
		for (const candidate of periodCandidates[i]) {
			const nextSeconds = Int32Array.from(remainingSeconds);
			const nextPoints = Int32Array.from(remainingPoints);
			let possible = true;
			for (let k = 0; k < playerCount; k++) {
				nextSeconds[k] -= candidate.seconds[k];
				nextPoints[k] -= candidate.points[k];
				if (nextSeconds[k] < minSeconds[i + 1][k] - toleranceSeconds
					|| nextSeconds[k] > maxSeconds[i + 1][k] + toleranceSeconds) {
					possible = false;
					break;
				}
			}
			if (!possible) continue;
			chosen.push(candidate.start);
			visit(i + 1, nextSeconds, nextPoints);
			chosen.pop();
			if (count >= 2) return;
		}
	};
	visit(0, Int32Array.from(targetSeconds), Int32Array.from(targetPoints));
	return { count, starts };
}

/**
 * @description Resolves every later period's start five for both sides at once using the box
 * score's exact `upTime` and `plusMinus`.
 *
 * The substitution log alone leaves some period starts ambiguous or, when one period has no
 * unique five, forces the carried lineup. Plus/minus does not restate minutes: it only selects
 * among the fives that already satisfy the recorded sub log and the exact upTime, so a game is
 * resolved only when one assignment across all periods matches both targets. Any other case
 * returns null and the caller keeps the upTime-only derivation.
 * @param {{periods: number[], eventsByPeriod: Map<number, Array<Record<string, any>>>, starters: {home: string[], away: string[]}, rosterBySide: {home: string[], away: string[]}, upTimeByPlayer: Map<string, number>, plusMinusByPlayer: Map<string, number>, pinnedStarts?: Map<number, {home: string[], away: string[]}>, tolerances?: {seconds?: number, points?: number}}} input - Game targets
 * @returns {Map<number, {home: string[], away: string[]}>|null} Resolved five per later period
 */
export function resolveCbaPeriodStartLineups(input) {
	const {
		periods, eventsByPeriod, starters, rosterBySide, upTimeByPlayer, plusMinusByPlayer,
	} = input || {};
	const toleranceSeconds = Number(input?.tolerances?.seconds ?? CBA_UP_TIME_TOLERANCE_SECONDS);
	const tolerancePoints = Number(input?.tolerances?.points ?? CBA_PLUS_MINUS_TOLERANCE);
	if (!Array.isArray(periods) || periods.length === 0) return null;
	if (!starters || starters.home?.length !== 5 || starters.away?.length !== 5) return null;
	const laterPeriods = periods.filter((period) => period > 1).sort((a, b) => a - b);
	if (laterPeriods.length === 0) return null;
	const resolved = new Map();
	for (const side of /** @type {const} */ (['home', 'away'])) {
		const localIds = (rosterBySide?.[side] || []).map(String);
		if (localIds.length < 5 || new Set(localIds).size !== localIds.length) return null;
		const index = new Map(localIds.map((id, i) => [id, i]));
		const targetSeconds = new Int32Array(localIds.length);
		const targetPoints = new Int32Array(localIds.length);
		const eligible = [];
		for (let i = 0; i < localIds.length; i++) {
			const upTime = upTimeByPlayer?.get(localIds[i]);
			const plusMinus = plusMinusByPlayer?.get(localIds[i]);
			if (!Number.isFinite(upTime) || !Number.isFinite(plusMinus)) return null;
			targetSeconds[i] = Math.round(upTime);
			targetPoints[i] = Math.round(plusMinus);
			if (upTime > 0) eligible.push(localIds[i]);
		}
		if (eligible.length < 5) return null;

		// The first period is fixed by the box score's starters; subtracting it leaves the
		// remaining periods' targets. A candidate five whose sub replay breaks is not a five.
		const firstPeriod = simulateCbaPeriodStart(starters[side], eventsByPeriod?.get(1) || [], 600, side, index);
		if (!firstPeriod) return null;
		for (let i = 0; i < localIds.length; i++) {
			targetSeconds[i] -= firstPeriod.seconds[i];
			targetPoints[i] -= firstPeriod.points[i];
		}

		const candidatesByPeriod = [];
		for (const period of laterPeriods) {
			const events = eventsByPeriod?.get(period) || [];
			const length = period <= 4 ? 600 : 300;
			const candidates = [];
			// A supplement's declared five for this period joins the candidate pool first.
			// It is not trusted on its own: the same sub replay and box targets decide.
			const pinned = input?.pinnedStarts instanceof Map ? input.pinnedStarts.get(period) : null;
			if (pinned?.[side]) {
				const simulated = simulateCbaPeriodStart(pinned[side].map(String), events, length, side, index);
				if (simulated) {
					candidates.push({ start: pinned[side].map(String), seconds: simulated.seconds, points: simulated.points, dropped: simulated.dropped });
				}
			}
			for (const start of kCombinations(eligible, 5)) {
				const simulated = simulateCbaPeriodStart(start, events, length, side, index);
				if (simulated) {
					candidates.push({ start, seconds: simulated.seconds, points: simulated.points, dropped: simulated.dropped });
				}
			}
			// A five that needs an inconsistent row reduced is only admitted when no five
			// replays the whole log, so the strictness for consistent games is unchanged.
			const cleanCandidates = candidates.filter((candidate) => candidate.dropped.length === 0);
			const admitted = cleanCandidates.length > 0 ? cleanCandidates : candidates;
			if (admitted.length === 0) return null;
			candidatesByPeriod.push(admitted);
		}
		const solution = solveCbaPeriodStarts(
			candidatesByPeriod, targetSeconds, targetPoints, toleranceSeconds, tolerancePoints,
		);
		if (solution.count !== 1) return null;
		for (let i = 0; i < laterPeriods.length; i++) {
			if (!resolved.has(laterPeriods[i])) resolved.set(laterPeriods[i], { home: [], away: [] });
			resolved.get(laterPeriods[i])[side] = solution.starts[0][i].slice();
		}
	}
	return resolved;
}

/**
 * @description Transforms the normalized CBA play-by-play payload into database-ready event
 * and stint rows using a single chronological pass.
 * @param {string} gameId - Unified game identifier (e.g. `CBA2024_100110655`)
 * @param {Object} rawJson - Normalized payload containing `events` and `players`
 * @param {string|null} [competitionId=null] - Competition identifier stamped onto every row
 * @param {{home: string[], away: string[], rosterBySide?: {home: string[], away: string[]}, rosterByTeam?: Record<string, string[]>, statsByPlayer?: Map<string, {upTime: number, plusMinus: number}>}|null} [lineupContext=null] - Box-score starters, rosters and exact player targets
 * @returns {{events: Record<string, any>[], stints: Record<string, any>[]}} Event and stint rows
 */
export function transformCbaPbp(gameId, rawJson, competitionId = null, lineupContext = null) {
	if (!rawJson || typeof rawJson !== 'object') {
		return { events: [], stints: [] };
	}
	const rows = Array.isArray(rawJson.events) ? rawJson.events : null;
	if (!rows || rows.length === 0) {
		return { events: [], stints: [] };
	}

	const compId = competitionId
		? String(competitionId)
		: (rawJson.competitionId ?? rawJson.competition_id ?? null);
	const homeTeamId = rawJson.homeTeamId !== undefined && rawJson.homeTeamId !== null && rawJson.homeTeamId !== ''
		? String(rawJson.homeTeamId) : null;
	const awayTeamId = rawJson.awayTeamId !== undefined && rawJson.awayTeamId !== null && rawJson.awayTeamId !== ''
		? String(rawJson.awayTeamId) : null;

	// Roster map: name -> side/id. Lineups are seeded from the caller-supplied box-score
	// starters: the roster payload's own `gameStart` flag lists 6-15 players per side for the
	// season, so using it produced lineups of 6+ players and 1.8% five-player exposure.
	/** @type {Map<string, Array<{side: 'home'|'away', playerId: string|null}>>} */
	const playerInfo = new Map();
	const lineups = { home: new Set(), away: new Set() };
	for (const entry of Array.isArray(rawJson.players) ? rawJson.players : []) {
		if (!entry || typeof entry !== 'object') continue;
		const alias = entry.cnAlias !== undefined && entry.cnAlias !== null ? String(entry.cnAlias) : '';
		if (!alias) continue;
		const side = entry.side === 'away' ? 'away' : 'home';
		const playerId = entry.playerId !== undefined && entry.playerId !== null && entry.playerId !== ''
			? String(entry.playerId) : null;
		const aliases = playerInfo.get(alias) ?? [];
		aliases.push({ side, playerId });
		playerInfo.set(alias, aliases);
	}

	// Only an exactly-five-per-side context is a lineup source. A malformed context seeds
	// nothing, so the reconstruction can never invent a lineup.
	const homeStarters = Array.isArray(lineupContext?.home) ? lineupContext.home.map(String) : [];
	const awayStarters = Array.isArray(lineupContext?.away) ? lineupContext.away.map(String) : [];
	const hasLineupContext = homeStarters.length === 5 && awayStarters.length === 5
		&& new Set(homeStarters).size === 5 && new Set(awayStarters).size === 5;
	if (hasLineupContext) {
		for (const playerId of homeStarters) lineups.home.add(playerId);
		for (const playerId of awayStarters) lineups.away.add(playerId);
	}

	/**
	 * @description Resolves one SUB segment to its side and the entering/leaving player ids.
	 * @param {CbaPbpSegment} seg - Classified substitution segment
	 * @param {Record<string, any>} row - Raw feed row owning the segment
	 * @param {'home'|'away'} rowTypeSide - Side of the row's primary actor
	 * @param {string[]} knownNames - Row's `playerCNNames`
	 * @returns {{side: 'home'|'away', inId: string|null, outId: string|null}} Resolution
	 */
	const resolveSub = (seg, row, rowTypeSide, knownNames) => {
		const inInfo = resolveCbaRosterPlayer(seg.player, rowTypeSide, playerInfo, knownNames.includes(String(seg.player)));
		const outInfo = resolveCbaRosterPlayer(seg.secondary, inInfo?.side ?? rowTypeSide, playerInfo, knownNames.includes(String(seg.secondary)));
		return {
			side: inInfo?.side || outInfo?.side || rowTypeSide,
			inId: inInfo?.playerId ?? null,
			outId: outInfo?.playerId ?? null,
		};
	};

	// Sub rows that cannot describe a change of five are reduced inside each candidate's
	// replay below, so they do not block the exposure gate; the count is reported.
	let droppedSubstitutions = 0;
	/** @type {Map<number, Set<number>>} */
	const droppedSegments = new Map();

	// Pre-scan the period-break lineups: the feed omits the substitutions made between
	// periods, so each later period's five is derived from its own substitution log. The log
	// alone leaves 37.7% of period-sides unresolved, so the box score's exact upTime and
	// plusMinus select among the candidate fives; a unique selection wins, otherwise the
	// upTime-only derivation below still applies.
	/** @type {Map<number, {home: string[]|null, away: string[]|null}>} */
	const derivedByPeriod = new Map();
	if (hasLineupContext && (lineupContext?.rosterBySide || lineupContext?.rosterByTeam)) {
		/** @type {Map<string, Array<[string, string]>>} */
		const swapsByPeriodSide = new Map();
		/** @type {Map<number, Array<Record<string, any>>>} */
		const timelineByPeriod = new Map();
		let unresolvedSubs = 0;
		let prevHomeScore = 0;
		let prevAwayScore = 0;
		// A supplement's break substitutions are the rows the official feed deletes. They
		// are applied at the period's opening clock and still pass the same replay and the
		// box score's exact targets before they seed anything.
		const suppliedByPeriod = lineupContext?.periodSubstitutions instanceof Map
			? lineupContext.periodSubstitutions : null;
		const sideByPlayerId = new Map();
		for (const side of /** @type {const} */ (['home', 'away'])) {
			for (const id of lineupContext.rosterBySide?.[side] || []) sideByPlayerId.set(String(id), side);
		}
		for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
			const rawRow = rows[rowIndex];
			if (!rawRow || typeof rawRow !== 'object') continue;
			const rawPeriod = Number.parseInt(rawRow.quarterNum, 10) || 1;
						const rawRowSide = Number(rawRow.type) === 2 ? 'away' : 'home';
			const rawSecs = parseCbaClockToSeconds(rawRow.minutes, rawRow.seconds);
			const rawKnownNames = Array.isArray(rawRow.playerCNNames)
				? rawRow.playerCNNames.filter(n => n !== null && n !== undefined).map(String)
				: [];
			if (!timelineByPeriod.has(rawPeriod)) {
				timelineByPeriod.set(rawPeriod, []);
				const openSecs = rawPeriod <= 4 ? 600 : 300;
				for (const [inId, outId] of suppliedByPeriod?.get(rawPeriod) || []) {
					const side = sideByPlayerId.get(String(inId)) || sideByPlayerId.get(String(outId));
					if (!side) continue;
					const key = `${rawPeriod}:${side}`;
					if (!swapsByPeriodSide.has(key)) swapsByPeriodSide.set(key, []);
					if (!swapsByPeriodSide.get(key).some(([a, b]) => a === String(inId) && b === String(outId))) {
						swapsByPeriodSide.get(key).unshift([String(inId), String(outId)]);
					}
					timelineByPeriod.get(rawPeriod).push({
						kind: 'sub', secs: openSecs, side,
						inId: String(inId), outId: String(outId), rowIndex: -1, segIndex: -1,
					});
				}
			}
			const periodEvents = timelineByPeriod.get(rawPeriod);
			const rowSegments = classifyCbaText(rawRow.textualFormat, rawKnownNames);
			for (let segIndex = 0; segIndex < rowSegments.length; segIndex++) {
				const seg = rowSegments[segIndex];
				if (seg.action !== 'SUB') continue;
				const resolvedSub = resolveSub(seg, rawRow, rawRowSide, rawKnownNames);
				if (!resolvedSub.inId || !resolvedSub.outId) { unresolvedSubs++; continue; }
				const key = `${rawPeriod}:${resolvedSub.side}`;
				if (!swapsByPeriodSide.has(key)) swapsByPeriodSide.set(key, []);
				swapsByPeriodSide.get(key).push([resolvedSub.inId, resolvedSub.outId]);
				periodEvents.push({
					kind: 'sub', secs: rawSecs, side: resolvedSub.side,
					inId: resolvedSub.inId, outId: resolvedSub.outId, rowIndex, segIndex,
				});
			}
			const homeScore = Number(rawRow.homeScore);
			const awayScore = Number(rawRow.visitorScore);
			if (Number.isFinite(homeScore) && Number.isFinite(awayScore)
				&& (homeScore !== prevHomeScore || awayScore !== prevAwayScore)) {
				periodEvents.push({
					kind: 'score', secs: rawSecs,
					homeDelta: homeScore - prevHomeScore, awayDelta: awayScore - prevAwayScore,
				});
				prevHomeScore = homeScore;
				prevAwayScore = awayScore;
			}
		}
		const carried = { home: new Set(lineups.home), away: new Set(lineups.away) };
		const periods = [...new Set(rows.map(row => Number.parseInt(row?.quarterNum, 10) || 1))].sort((a, b) => a - b);
		// An unresolved substitution leaves a hole in the period log, so plus/minus must not
		// guess across it.
		const upTimeByPlayer = new Map();
		const plusMinusByPlayer = new Map();
		for (const [playerId, stats] of (lineupContext.statsByPlayer || new Map())) {
			upTimeByPlayer.set(String(playerId), stats.upTime);
			plusMinusByPlayer.set(String(playerId), stats.plusMinus);
		}
		// A supplement's declared period fives enter the same candidate set and must pass the
		// recorded sub replay before the box score's exact targets accept them.
		const pinnedStarts = lineupContext?.periodStarts instanceof Map ? lineupContext.periodStarts : null;
		const resolved = unresolvedSubs === 0 && upTimeByPlayer.size > 0 && plusMinusByPlayer.size > 0
			? resolveCbaPeriodStartLineups({
				periods, eventsByPeriod: timelineByPeriod,
				starters: { home: homeStarters, away: awayStarters },
				rosterBySide: lineupContext.rosterBySide || { home: [], away: [] },
				upTimeByPlayer, plusMinusByPlayer, pinnedStarts,
			})
			: null;

		for (const period of periods) {
			const entry = { home: null, away: null };
			for (const side of /** @type {const} */ (['home', 'away'])) {
				const swaps = swapsByPeriodSide.get(`${period}:${side}`) || [];
				if (period > 1) {
					const resolvedStart = resolved?.get(period)?.[side] ?? null;
					const teamId = side === 'home' ? homeTeamId : awayTeamId;
					const candidates = lineupContext.rosterBySide?.[side]
						|| lineupContext.rosterByTeam?.[side]
						|| lineupContext.rosterByTeam?.[teamId]
						|| [];
					const derived = resolvedStart || (swaps.length > 0
						? deriveCbaPeriodStartLineup(swaps, carried[side], candidates)
						: null);
					if (derived) {
						entry[side] = derived;
						carried[side] = new Set(derived);
					}
				}
				for (const [inId, outId] of swaps) {
					applyCbaSubstitution(carried[side], [inId, outId]);
				}
			}
			derivedByPeriod.set(period, entry);
		}

		// Replay the accepted five for every period and record the sub rows that cannot
		// apply. Those rows are reduced for the exposure gate instead of blocking the game,
		// and their count is reported.
		const sideIndexes = {
			home: new Map((lineupContext.rosterBySide?.home || []).map((id, i) => [String(id), i])),
			away: new Map((lineupContext.rosterBySide?.away || []).map((id, i) => [String(id), i])),
		};
		for (const period of periods) {
			const length = period <= 4 ? 600 : 300;
			const entry = derivedByPeriod.get(period) || { home: null, away: null };
			for (const side of /** @type {const} */ (['home', 'away'])) {
				// The first period is fixed by the box-score starters; later periods use the
				// five the period-break derivation seated.
				const start = period === 1
					? (side === 'home' ? homeStarters : awayStarters)
					: entry[side];
				if (!start) continue;
				const simulated = simulateCbaPeriodStart(start, timelineByPeriod.get(period) || [], length, side, sideIndexes[side]);
				if (!simulated) continue;
				for (const dropped of simulated.dropped) {
					droppedSubstitutions += 1;
					if (!droppedSegments.has(dropped.rowIndex)) droppedSegments.set(dropped.rowIndex, new Set());
					droppedSegments.get(dropped.rowIndex).add(dropped.segIndex);
				}
			}
		}
	}

	/** @type {Record<string, any>[]} */
	const events = [];
	/** @type {Record<string, any>[]} */
	const stints = [];

	/** @type {CbaOpenStint|null} */
	let openStint = null;
	let stintIndex = 1;
	/** @type {number|null} Period of the row currently being processed */
	let curPeriod = null;
	/**
	 * Full length of the current period in seconds, consumed by the first stint that opens
	 * in that period. Null once the first stint has opened on the period boundary.
	 * @type {number|null}
	 */
	let periodStartSecs = null;
	let prevWasSub = false;
	let runningHome = 0;
	let runningAway = 0;

	/**
	 * @description Closes the open stint at `anchorRow`, emits it when it satisfies the guard,
	 * and resets the accumulator. Lineups are snapshotted here, before any substitution applies.
	 * @param {{clock: string, secs: number}|null} anchorRow - Row whose clock ends the stint
	 * @returns {void}
	 */
	const closeStint = (anchorRow) => {
		if (!openStint || !anchorRow) return;

		const homePlayers = Array.from(lineups.home).sort();
		const awayPlayers = Array.from(lineups.away).sort();
		const emitted = openStint.hasPlay || homePlayers.length > 0 || awayPlayers.length > 0;
		if (emitted) {
			const duration = Math.max(0, Number((openStint.startSecs - anchorRow.secs).toFixed(2)));
			const possessions = Math.max(
				0,
				Number((openStint.fga + (0.44 * openStint.fta) - openStint.oreb + openStint.tov).toFixed(1))
			);
			stints.push({
				stint_id: `${gameId}_stint_${openStint.period}_${stintIndex}`,
				game_id: String(gameId),
				competition_id: compId,
				period: Number(openStint.period),
				start_clock: openStint.startClock,
				end_clock: anchorRow.clock,
				duration_seconds: duration,
				home_lineup_hash: JSON.stringify(homePlayers),
				away_lineup_hash: JSON.stringify(awayPlayers),
				home_pts: runningHome - openStint.startHome,
				away_pts: runningAway - openStint.startAway,
				possessions
			});
			stintIndex++;
		}
		openStint = null;
	};

	for (let i = 0; i < rows.length; i++) {
		const raw = rows[i];
		if (!raw || typeof raw !== 'object') continue;
		const row = raw;

		const period = Number.parseInt(row.quarterNum, 10) || 1;
		const secs = parseCbaClockToSeconds(row.minutes, row.seconds);
		const clock = formatCbaClock(row.minutes, row.seconds);
		const gameSecs = calculateGameSecondsRemaining(period, secs);
		const rowTypeSide = Number(row.type) === 2 ? 'away' : 'home';
		const knownNames = Array.isArray(row.playerCNNames)
			? row.playerCNNames.filter(n => n !== null && n !== undefined).map(String)
			: [];
		const segments = classifyCbaText(row.textualFormat, knownNames);
		// Substitutions the accepted five could not apply are reduced here too, so the
		// emitted five never gains the repeated/mis-ordered row's phantom player.
		const droppedForRow = droppedSegments.get(i) || null;
		const activeSegments = droppedForRow
			? segments.filter((_, index) => !droppedForRow.has(index))
			: segments;
		const isSub = activeSegments.some(seg => seg.action === 'SUB');

		// Score before this row applies. A stint opened by a scoring row (a period's first
		// basket, or the row following a substitution run) must start from this value so the
		// row's points land inside the new stint instead of falling between two stints.
		const preRowHome = runningHome;
		const preRowAway = runningAway;

		// 1. Period boundary: close the previous period's final stint on its last row, before
		//    the current (new period) row mutates the running score.
		if (curPeriod === null) {
			curPeriod = period;
			periodStartSecs = period <= 4 ? 600 : 300;
		} else if (period !== curPeriod) {
			// Close at the period boundary, not at the last event's clock: the rows do not
			// reach 0:00, and that trailing clock is still the closing stint's time.
			closeStint({ clock: '0:00', secs: 0 });
			curPeriod = period;
			periodStartSecs = period <= 4 ? 600 : 300;
			stintIndex = 1;
			prevWasSub = false;
			// Re-seed from the derived period-break five when the period's subs pin one.
			const derived = derivedByPeriod.get(period);
			if (derived?.home) lineups.home = new Set(derived.home);
			if (derived?.away) lineups.away = new Set(derived.away);
		}

		// 2. Substitution runs (consecutive SUB rows) close the stint before any lineup change
		//    or score delta applies, so the emitted lineups are the pre-substitution units and
		//    the next stint owns the row's score change.
		if (isSub && !prevWasSub) {
			closeStint({ clock, secs });
		}

		// 3. Apply this row's post-action score. Corrections can dip the totals; carrying the
		//    feed value forward keeps every event aligned with the official scoreboard.
		const homeScore = Number(row.homeScore);
		const awayScore = Number(row.visitorScore);
		if (Number.isFinite(homeScore)) runningHome = homeScore;
		if (Number.isFinite(awayScore)) runningAway = awayScore;

		// 4. Any row opens a fresh stint when none is open (administrative rows included).
		if (!openStint) {
			// Open on the period boundary when this is the period's first stint: the feed
			// starts at its first event, and the clock before it is the same lineup.
			const startSecs = periodStartSecs ?? secs;
			const startClock = periodStartSecs === null
				? clock
				: formatCbaClock(Math.floor(startSecs / 60), startSecs % 60);
			periodStartSecs = null;
			openStint = {
				period: curPeriod,
				startClock,
				startSecs,
				startHome: preRowHome,
				startAway: preRowAway,
				fga: 0,
				fta: 0,
				oreb: 0,
				tov: 0,
				hasPlay: false
			};
		}

		// 5. Lineup changes apply only after the potential close above; every other segment
		//    counts toward the open stint's possession estimate.
		for (const seg of activeSegments) {
			if (seg.action === 'SUB') {
				const resolvedSub = resolveSub(seg, row, rowTypeSide, knownNames);
				const lineup = resolvedSub.side === 'home' ? lineups.home : lineups.away;
				applyCbaSubstitution(lineup, [resolvedSub.inId, resolvedSub.outId]);
				continue;
			}
			if (CBA_ADMIN_EVENT_TYPES.has(seg.action)) continue;
			openStint.hasPlay = true;
			if (POSSESSION_FGA_TYPES.has(seg.action)) openStint.fga++;
			else if (POSSESSION_FTA_TYPES.has(seg.action)) openStint.fta++;
			else if (seg.action === 'ORB') openStint.oreb++;
			else if (seg.action === 'TOV') openStint.tov++;
		}

		// 6. Emit one event per atomic segment, resolving ids through the roster map.
		for (let segIdx = 0; segIdx < segments.length; segIdx++) {
			if (droppedForRow?.has(segIdx)) continue;
			const seg = segments[segIdx];
			const side = resolveSegmentSide(seg, row, rowTypeSide, playerInfo);
			const teamId = side === 'home' ? homeTeamId : side === 'away' ? awayTeamId : null;
			const primaryName = knownNames.length > 0 ? knownNames[0] : null;
			const playerInfoForSegment = seg.player
				? resolveCbaRosterPlayer(seg.player, primaryName === seg.player ? rowTypeSide : null, playerInfo, knownNames.includes(seg.player))
				: null;
			const secondaryPlayerInfo = seg.secondary
				? resolveCbaRosterPlayer(seg.secondary, seg.action === 'SUB' ? playerInfoForSegment?.side ?? rowTypeSide : null, playerInfo, knownNames.includes(seg.secondary))
				: null;
			const playerId = playerInfoForSegment?.playerId ?? null;
			const secondaryPlayerId = secondaryPlayerInfo?.playerId ?? null;

			events.push({
				event_id: `${gameId}_${i}_${segIdx}`,
				game_id: String(gameId),
				competition_id: compId,
				period: Number(period),
				clock,
				seconds_remaining: secs,
				game_seconds_remaining: gameSecs,
				event_type: seg.action,
				sub_type: null,
				team_id: teamId,
				player_id: playerId,
				secondary_player_id: secondaryPlayerId,
				description: String(row.textualFormat ?? '').trim(),
				home_score: runningHome,
				away_score: runningAway,
				loc_x: null,
				loc_y: null,
				shot_distance: null,
				is_scoring_play: MADE_SHOT_TYPES.has(seg.action) ? 1 : 0
			});
		}

		prevWasSub = isSub;
	}

	// 7. EOF: close any stint still open on the period's declared end, because the
	// final event is before 0:00 and that trailing clock belongs to the same lineup.
	closeStint({ clock: '0:00', secs: 0 });

	return {
		events,
		stints,
		diagnostics: {
			substitutionsDropped: droppedSubstitutions,
			deletedBreakRows: Array.isArray(rawJson.deletedBreakRows) ? rawJson.deletedBreakRows : [],
		},
	};
}
