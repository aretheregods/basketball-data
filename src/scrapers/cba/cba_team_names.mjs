/**
 * @description Readable English labels for the CBA's canonical team slugs.
 *
 * The catalog identifies a team by its slug (`guangdong-tigers`), while the official feed
 * publishes only the Chinese sponsor name (`广东东阳光`). A catalog column that is read by
 * an English-language page cannot carry that name, so the label is derived from the slug
 * the repository already curates. Nothing outside the slug is consulted: a team the
 * mapping file has never seen keeps whatever name the feed published.
 */

/**
 * @description Title-cases one canonical slug into a display name.
 * @param {string} slug - Canonical team slug, e.g. `guangdong-tigers`
 * @returns {string} Display name, e.g. `Guangdong Tigers`; a slug with no Latin word is
 *   returned unchanged rather than transliterated
 */
export function cbaTeamDisplayName(slug) {
	const text = String(slug ?? '').trim();
	if (!text) return '';
	const words = text.split('-').filter(Boolean);
	if (!words.every((word) => /^[a-z0-9]+$/i.test(word))) return text;
	return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(' ');
}

/**
 * @description First three letters of a team's city word.
 * @param {string[]} words - Slug words
 * @returns {string} Candidate code, upper-cased
 */
function cityCode(words) {
	return String(words[0] ?? '').slice(0, 3).toUpperCase();
}

/**
 * @description Builds a unique three-letter code for every Latin slug in a league.
 *
 * The first choice is the city's first three letters (`GUA` for Guangdong). A team that
 * shares that prefix with another one keeps the same two letters and takes its next
 * consonant from the rest of the slug, so two teams never print the same code. A slug
 * with no Latin word gets no code; the page falls back to its name.
 *
 * @param {Iterable<string>} slugs - Canonical team slugs
 * @returns {Map<string, string|null>} Slug -> three-letter code, or null
 */
export function buildCbaAbbreviations(slugs) {
	const ordered = [...new Set(slugs)].sort();
	const used = new Set();
	const codes = new Map();
	for (const slug of ordered) {
		const text = String(slug ?? '').trim();
		const words = text.split('-').filter(Boolean);
		if (!words.length || !/^[a-z]+$/i.test(words[0])) {
			codes.set(text, null);
			continue;
		}
		let code = cityCode(words);
		const pool = (words.join('') || '').toUpperCase();
		let index = 3;
		while (used.has(code) && index < pool.length) {
			code = `${words[0].slice(0, 2).toUpperCase()}${pool[index]}`;
			index += 1;
		}
		let attempt = 1;
		while (used.has(code)) {
			code = `${words.slice(0, 2).map((word) => word.charAt(0).toUpperCase()).join('')}${attempt}`;
			attempt += 1;
		}
		used.add(code);
		codes.set(text, code);
	}
	return codes;
}

/**
 * @description Builds display names and codes for a league's canonical team slugs.
 * @param {Iterable<string>} slugs - Canonical team slugs
 * @returns {Map<string, {name: string, abbreviation: string|null}>} Slug -> labels
 */
export function buildCbaTeamLabels(slugs) {
	const abbreviations = buildCbaAbbreviations(slugs);
	const labels = new Map();
	for (const [slug, abbreviation] of abbreviations) {
		labels.set(slug, { name: cbaTeamDisplayName(slug), abbreviation });
	}
	return labels;
}
