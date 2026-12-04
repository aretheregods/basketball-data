// Tencent's CBA live text keeps the substitutions made between periods that the official
// CBA feed deletes. The numeric `mid` is the official schedule ID (`100008:<scheduleId>`),
// so a game is addressable without an index. The text is read-only; this provider never
// rewrites the log, and every declared substitution is still validated against the box
// score's exact `upTime`/`plusMinus` by the PBP transformer.

const TEXT_HOST = 'https://matchweb.sports.qq.com';
const COMPETITION_ID = '100008';

/**
 * @description Tencent live-text substitution at a period boundary.
 * @typedef {Object} CbaBreakSubstitution
 * @property {number} period - Period whose start the substitution changes
 * @property {string} inName - Entering player's provider name
 * @property {string} outName - Leaving player's provider name
 * @property {string} clock - Period-start clock (`10:00`, `12:00` or overtime)
 */

/**
 * @description Builds a Tencent API URL with the app parameters the feed requires.
 * @param {string} pathAndQuery - Path and query, without the app parameters
 * @returns {string} Absolute URL
 */
function tencentUrl(pathAndQuery) {
	const separator = pathAndQuery.includes('?') ? '&' : '?';
	return `${TEXT_HOST}${pathAndQuery}${separator}AppName=kanbisai&AppOS=iphone&AppVersion=1.0&webVersion=1`;
}

/**
 * @description Derives the Tencent match id for an official CBA schedule id. The feed
 * uses `100008:<scheduleId>` for every CBA game.
 * @param {string} scheduleId - Official CBA schedule id
 * @returns {string} Tencent match id
 */
export function tencentMatchId(scheduleId) {
	return `${COMPETITION_ID}:${String(scheduleId)}`;
}

/**
 * @description Fetches the full live-text event list for a game. The index returns event
 * ids newest-first and the detail endpoint returns their bodies in batches.
 * @param {string} scheduleId - Official CBA schedule id
 * @param {{batchSize?: number, fetchImpl?: typeof fetch}} [options] - Batch size / fetch override
 * @returns {Promise<Array<Record<string, any>>>} Live-text events
 */
export async function fetchTencentCbaText(scheduleId, options = {}) {
	const doFetch = options.fetchImpl || fetch;
	const batchSize = Number(options.batchSize) || 50;
	const mid = String(scheduleId).split(':').pop();
	const indexResponse = await doFetch(tencentUrl(`/textLive/index?competitionId=${COMPETITION_ID}&matchId=${mid}`), {
		headers: { 'user-agent': 'Mozilla/5.0' },
	});
	const index = await indexResponse.json();
	if (!Array.isArray(index) || index[0] !== 0 || !Array.isArray(index[1])) {
		throw new Error(`Tencent live text index failed for ${scheduleId}: ${JSON.stringify(index).slice(0, 120)}`);
	}
	const ids = index[1].map(String);
	const events = [];
	for (let offset = 0; offset < ids.length; offset += batchSize) {
		const chunk = ids.slice(offset, offset + batchSize).join(',');
		const response = await doFetch(tencentUrl(`/textLive/detail?competitionId=${COMPETITION_ID}&matchId=${mid}&ids=${chunk}`), {
			headers: { 'user-agent': 'Mozilla/5.0' },
		});
		const detail = await response.json();
		if (!Array.isArray(detail) || detail[0] !== 0 || !detail[1] || typeof detail[1] !== 'object') {
			throw new Error(`Tencent live text detail failed for ${scheduleId}: ${JSON.stringify(detail).slice(0, 120)}`);
		}
		for (const event of Object.values(detail[1])) events.push(event);
	}
	return events;
}

/**
 * @description Extracts the substitutions made at a period boundary. Tencent records them
 * at the period's opening clock (`10:00` for 10-minute periods, `12:00` for 12-minute
 * periods and `5:00` for overtime); the official feed deletes the same rows, which is why
 * no official payload contains them. Only a `...队换人，X上场，换下Y` or `...队换人，X换下Y`
 * row at the boundary clock is a break substitution; admin rows are ignored.
 * @param {Array<Record<string, any>>} events - Tencent live-text events
 * @param {{periodSeconds?: number}} [options] - Period length (default 600 seconds)
 * @returns {CbaBreakSubstitution[]} Break substitutions, one per changed player
 */
export function extractTencentBreakSubstitutions(events, options = {}) {
	const periodSeconds = Number(options.periodSeconds) || 600;
	const result = [];
	for (const event of Array.isArray(events) ? events : []) {
		const content = String(event?.content ?? '').trim();
		const period = Number(event?.quarter);
		const clock = String(event?.quarterTime ?? '').trim();
		if (!Number.isInteger(period) || period < 2 || !content) continue;
		const length = period <= 4 ? periodSeconds : 300;
		const [minuteText, secondText] = clock.split(':');
		const remaining = Number(minuteText) * 60 + Number(secondText);
		// The feed renders the opening clock as `10:00`, `12:00` or `05:00`; compare
		// seconds so the leading zero cannot hide a break row.
		if (!Number.isFinite(remaining) || remaining !== length) continue;
		const match = content.match(/^.+?队换人，(.+?)(?:上场，换下|换下)(.+?)$/);
		if (!match) continue;
		const inName = match[1].trim();
		const outName = match[2].trim();
		if (!inName || !outName || inName === outName) continue;
		if (result.some((row) => row.period === period && row.inName === inName && row.outName === outName)) continue;
		result.push({ period, inName, outName, clock });
	}
	return result;
}
