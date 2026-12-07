/**
 * @file The NBL shot-coordinate frame: declared, validated, and the only transform
 * the shot-context response may use.
 *
 * The captured `coordinates.x/y` are a 0–100 plane with no frame metadata in the
 * payload. Three facts fix the reading, and each was measured rather than assumed
 * (`docs/player-rating-specification.md` §4.9.1):
 *
 * 1. **Scale.** The provider's published basketball contract states the court it
 *    uses is **100 by 100** in these coordinates (Sportradar, *Global Basketball
 *    FAQs*). The captured envelope is 100 by 100, so the plane is that plane, and
 *    it is anisotropic: the 100 x units span the court's 28 m and the 100 y units
 *    its 15 m. An isotropic reading puts the closest three at 8.55 m instead of
 *    6.77 m and is refuted.
 * 2. **The plane's origin is not stable across seasons.** In 2021, 2022, 2024 and
 *    2025 it is a true global court: both teams' sides flip at halftime in 97–100%
 *    of games, and which end the fixture's home team starts on is arbitrary
 *    (home-left in 20–31% of games). In 2026 it is team-anchored: the payload's
 *    home team sits on the low-x half in **every** period of **every** game. No
 *    single fixture rule — home, lower team id, first shooter — reproduces the
 *    side in more than 46% of the earlier seasons.
 * 3. **So the anchor is resolved per team per period**, from where that team's own
 *    attempts cluster. That is correct under both conventions: on a global plane
 *    the cell's own shots still sit near the basket being attacked, and on a
 *    team-anchored plane the side simply never moves. The anchor never reads a
 *    shot's outcome and never fills a missing coordinate.
 *
 * The transform is confirmed against known basket geometry rather than trusted:
 * under it every located NBL three-point attempt lies at or beyond the 6.75 m
 * FIBA arc and at most 0.5% of two-point attempts lie beyond 7.5 m, in every
 * season the rating is fitted on.
 */

/** The declared frame. Any change to these numbers is a new declaration. */
export const NBL_SHOT_FRAME = Object.freeze({
	plane: Object.freeze({ length: 100, width: 100 }),
	courtMetres: Object.freeze({ length: 28, width: 15 }),
	/** The basket sits on the baseline, halfway across the court. */
	basketY: 50,
	/** The two baselines a team's attacking basket can occupy. */
	basketXs: Object.freeze([0, 100]),
	/** The FIBA three-point arc the transform is validated against. */
	threePointArcMetres: 6.75,
	/** The far edge of a plausible two-point attempt, used as the ceiling test. */
	twoPointCeilingMetres: 7.5,
});

const metresPerX = NBL_SHOT_FRAME.courtMetres.length / NBL_SHOT_FRAME.plane.length;
const metresPerY = NBL_SHOT_FRAME.courtMetres.width / NBL_SHOT_FRAME.plane.width;

const median = values => {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};

/**
 * Resolves each team's attacking baseline in each period from its own attempts.
 *
 * The rule is deliberately local: a cell's anchor is the baseline that end of the
 * court its attempts sit nearer, judged on the median `x` of the cell's located
 * attempts. A cell with no located attempt falls back to that team's whole-game
 * median, then to the low-x baseline, so the function always answers without
 * inventing a shot. It reads positions only — never a result.
 *
 * The key carries the game: two games between the same sides are different
 * captures, and a cell must never borrow another game's anchor.
 *
 * @param {{ gameId: string, teamId: string, period: number, x: number }[]} attempts Located attempts.
 * @returns {Map<string, 0|100>} ``gameId:teamId:period`` to the attacking baseline.
 */
export function nblAnchorMap(attempts) {
	const cells = new Map();
	const game = new Map();
	for (const attempt of attempts) {
		const key = `${attempt.gameId}:${attempt.teamId}:${attempt.period}`;
		if (!cells.has(key)) cells.set(key, []);
		cells.get(key).push(attempt.x);
		const gameKey = `${attempt.gameId}:${attempt.teamId}`;
		if (!game.has(gameKey)) game.set(gameKey, []);
		game.get(gameKey).push(attempt.x);
	}
	const anchors = new Map();
	for (const [key, values] of cells.entries()) {
		const centre = median(values);
		if (centre !== null && centre !== NBL_SHOT_FRAME.basketY) {
			anchors.set(key, centre < 50 ? 0 : 100);
			continue;
		}
		const gameKey = key.slice(0, key.lastIndexOf(':'));
		const teamCentre = median(game.get(gameKey) || []);
		anchors.set(key, teamCentre !== null && teamCentre >= 50 ? 100 : 0);
	}
	return anchors;
}

/**
 * Converts one captured attempt into the frame's metric geometry.
 *
 * A shot whose coordinates are not finite returns `null` rather than a guessed
 * value: the frame never fills a coordinate, so a missing attempt stays unlocated.
 *
 * @param {{ x: number|string|null, y: number|string|null, basketX: 0|100 }} shot
 * @returns {{ basketX: number, dxMetres: number, dyMetres: number, distanceMetres: number, behindBasket: boolean }|null}
 */
export function nblShotPoint(shot) {
	// `Number(null)` and `Number('')` are both 0, which would silently place an
	// unlocated shot on the basket. Absence is checked before conversion.
	const missing = value => value === null || value === undefined || value === '';
	if (missing(shot?.x) || missing(shot?.y)) return null;
	const x = Number(shot?.x);
	const y = Number(shot?.y);
	const basketX = Number(shot?.basketX);
	if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
	if (!NBL_SHOT_FRAME.basketXs.includes(basketX)) {
		throw new RangeError(`basket x ${String(shot?.basketX)} is not a declared baseline`);
	}
	const dxMetres = (x - basketX) * metresPerX;
	const dyMetres = (y - NBL_SHOT_FRAME.basketY) * metresPerY;
	return {
		basketX,
		dxMetres: Number(dxMetres.toFixed(4)),
		dyMetres: Number(dyMetres.toFixed(4)),
		distanceMetres: Number(Math.hypot(dxMetres, dyMetres).toFixed(4)),
		// A shot behind the baseline is reported rather than clamped: the caller
		// counts it as a coverage defect instead of moving it onto the court.
		behindBasket: dxMetres < 0,
	};
}

/**
 * Splits a season's located attempts into distance quartiles.
 *
 * The quartile boundaries are a property of the season's shot *mix*, not of any
 * outcome, and they only name a zone: the points-per-attempt rate for a zone is
 * always estimated on the training seasons and never on the season being scored
 * (`docs/player-rating-specification.md` §4.9).
 *
 * @param {number[]} distancesMetres Finite distances for one season.
 * @returns {{ cuts: number[], quartileOf: (value: number) => number }} The three
 *   cut points and the mapping from a distance to its 1–4 quartile index.
 */
export function nblDistanceQuartiles(distancesMetres) {
	const sorted = [...distancesMetres]
		.filter(value => Number.isFinite(value))
		.sort((a, b) => a - b);
	if (!sorted.length) return { cuts: [], quartileOf: () => 0 };
	const cutAt = share => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
	const cuts = [cutAt(0.25), cutAt(0.5), cutAt(0.75)];
	const quartileOf = value => {
		const numeric = Number(value);
		if (!Number.isFinite(numeric)) return 0;
		if (numeric < cuts[0]) return 1;
		if (numeric < cuts[1]) return 2;
		if (numeric < cuts[2]) return 3;
		return 4;
	};
	return { cuts, quartileOf };
}
