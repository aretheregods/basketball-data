/**
 * @file playerNameSlug.mjs
 * @description Builds the roster player identifier from a provider display name.
 *
 * A box-score capture and a play-by-play capture are separate payloads, so both
 * must derive the same identifier from the same name; otherwise every lineup
 * fails identity while each payload looks correct on its own.
 */

/**
 * Converts a player's display name to the roster's player identifier.
 *
 * Diacritics are transliterated to their base letter before slugifying
 * (`Pöllä` is `polla`), because the roster already stores them that way; an
 * accent-stripped form would silently leave the player unmatched.
 *
 * @param {string} name - Provider display name, e.g. `Rasmus Lindberg`.
 * @returns {string} Lowercase hyphenated identifier, e.g. `rasmus-lindberg`.
 */
export function playerNameSlug(name) {
	return String(name || '')
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, '')
		.trim()
		.replace(/[\s-]+/g, '-');
}
