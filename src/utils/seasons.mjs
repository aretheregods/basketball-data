/**
 * @file seasons.mjs
 * @description The in-progress season label per product league, in registry order.
 *
 * The refresh and the published-read both need this label: the API asks for a season by
 * the name the catalog stores (`WNBA2026`, `2026`, `2027`), so a guess would read nothing
 * and report a quiet league.
 */

/** Current season label per product league. Cross-calendar leagues use the start year. */
export const SEASONS = Object.freeze({
	NBA: '2026',
	WNBA: '2026',
	EUROLEAGUE: '2026',
	EUROCUP: '2026',
	BNXT: '2027',
	KORISLIIGA: '2026',
	BLEAGUE: '2026',
	CBA: '2026',
	NBL: '2026',
});
