/**
 * @file Shared team game-length resolution.
 *
 * The nine league adapters record the same statistical type — the number of minutes a
 * team played — in deliberately different vocabularies, because the providers do:
 *
 * | League family | Provider vocabulary for a team's game length |
 * |---|---|
 * | NBA, WNBA | a real, overtime-aware team total already in the table (`240`, `265`) |
 * | B.League | `PlayTime` on the full-game team row (`"200:00"`, `"300:00"`) |
 * | EuroLeague, EuroCup, BNXT, Korisliiga, CBA, NBL | nothing: no team-level duration field exists, so the adapter writes the regulation constant |
 *
 * The shared *type* is a duration in minutes. Translating a provider's vocabulary into
 * that type is the adapter's job (`BaseNormalizer.parseMinutesToFloat` handles
 * `"36:12"`, `"36.5"`, `"PT36M12S"` and numeric seconds). Resolving a game length from a
 * declared total plus the roster's minutes is this module's job, so the transform and the
 * audit cannot drift apart into two different rules.
 *
 * The rule is deliberately one-sided: the resolved length is never smaller than the
 * declared total, so a missing or partial roster can only fail to add overtime, never
 * shrink the denominator under an already-correct row.
 */

/**
 * One extra period is five players x five minutes = 25 player-minutes, so a roster sum
 * that exceeds the declared total by more than five minutes cannot be display rounding.
 * The 1–5 minute band is a roster-completeness defect, reported separately by the audit
 * and deliberately not derived from.
 */
export const OT_DERIVATION_MINUTE_TOLERANCE = 5;

/**
 * @description Rounds a duration to the nearest second, which is the finest resolution any
 * provider actually records. Keeps a derived `224.99999` from being stored as `224:59`.
 * @param {number} value - Duration in minutes.
 * @returns {number} Duration in minutes, rounded to the nearest second.
 */
const roundToSecond = (value) => Math.round(value * 60) / 60;

/**
 * @description Resolves a team-game's real length from a declared total and the sum of the
 * roster's minutes. Extra periods are inferred only when the roster sum exceeds the
 * declared total by more than {@link OT_DERIVATION_MINUTE_TOLERANCE}.
 * @param {number | null} declaredMinutes - The length the adapter/source already claims.
 * @param {number | null} playerMinutes - Sum of the team's player minutes, or null if no
 * roster was captured.
 * @returns {{ minutes: number | null, declared: number | null, playerSum: number | null, derived: boolean }}
 * `minutes` is the value to publish; `derived` says whether the roster produced it.
 */
export function resolveTeamGameMinutes(declaredMinutes, playerMinutes) {
	const declared = Number.isFinite(declaredMinutes) && Number(declaredMinutes) > 0 ? Number(declaredMinutes) : null;
	const playerSum = Number.isFinite(playerMinutes) && Number(playerMinutes) > 0 ? Number(playerMinutes) : null;

	// A zero or absent declared total still yields a roster-derived length, so it takes
	// the same second rounding as an inferred overtime total.
	if (declared === null) return { minutes: playerSum === null ? null : roundToSecond(playerSum), declared, playerSum, derived: playerSum !== null };
	if (playerSum === null) return { minutes: declared, declared, playerSum, derived: false };

	if (playerSum - declared > OT_DERIVATION_MINUTE_TOLERANCE) {
		return { minutes: roundToSecond(playerSum), declared, playerSum, derived: true };
	}
	return { minutes: declared, declared, playerSum, derived: false };
}

/**
 * @description Formats a duration in minutes as `MM:SS`, the team-row vocabulary B.League,
 * CBA and NBL already use. Publication of a game length uses one representation so a
 * derived overtime total is not silently a different shape from a declared one.
 * @param {number | null} minutes - Duration in minutes.
 * @returns {string | null} `"200:00"`, or null when the duration is unusable.
 */
export function formatTeamMinutes(minutes) {
	if (!Number.isFinite(minutes) || Number(minutes) <= 0) return null;
	const totalSeconds = Math.round(Number(minutes) * 60);
	const wholeMinutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${wholeMinutes}:${String(seconds).padStart(2, '0')}`;
}
