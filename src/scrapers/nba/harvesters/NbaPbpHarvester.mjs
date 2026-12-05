import fs from 'fs/promises';
import path from 'path';
import { HTTPClient, validateSchema } from '#utils';

/**
 * @description Number of periods an NBA game must reach before it can be final. A capture that
 * stops earlier is a mid-game snapshot, not a finished game.
 * @type {number}
 */
export const NBA_FINAL_MIN_PERIODS = 4;

/**
 * @description Reads a score from whichever field the payload uses. `Number('')` is 0, so an
 * empty or missing score must not be mistaken for a real zero.
 * @param {any} value - Raw score value.
 * @returns {number} Finite score, or NaN when the payload carries none.
 */
function readScore(value) {
	if (value === null || value === undefined || value === '') return Number.NaN;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * @description Extracts the play array from any supported NBA PBP payload shape.
 * @param {any} payload - Raw PBP payload.
 * @returns {Object[]} Play rows, or an empty array when none are present.
 */
function readActions(payload) {
	const actions = payload?.game?.actions || payload?.game?.plays || payload?.actions || payload?.plays;
	return Array.isArray(actions) ? actions : [];
}

/**
 * @description Decides whether a PBP payload can only describe a finished NBA game. The game page
 * embeds a live snapshot while a game is in progress: it stops in the current period and carries no
 * final score. Reusing that snapshot after the game ends silently freezes a partial capture, which
 * is how 14 finished games ended up with no loadable events (the transform refused them for a score
 * mismatch). A finished payload reaches at least the fourth period and its last play states a score.
 * @param {any} payload - Raw PBP payload.
 * @returns {boolean} True when the payload reaches a final period with a numeric score.
 */
export function isFinalNbaPbpPayload(payload) {
	const actions = readActions(payload);
	if (actions.length === 0) return false;
	const last = actions.at(-1);
	const period = Number(last?.period);
	const home = readScore(last?.scoreHome ?? last?.homeScore);
	const away = readScore(last?.scoreAway ?? last?.awayScore);
	return Number.isInteger(period) && period >= NBA_FINAL_MIN_PERIODS
		&& Number.isFinite(home) && Number.isFinite(away);
}

/**
 * @description Harvester & Network scraper for NBA Play-By-Play feeds.
 */
export class NbaPbpHarvester extends HTTPClient {
	/**
	 * @description Creates a harvester with a bounded timeout for each source, including response bodies.
	 * @param {{requestTimeoutMs?: number, cacheRoot?: string}} [options={}] - Network and cache configuration.
	 * @throws {RangeError} If the timeout is not a positive integer.
	 */
	constructor(options = {}) {
		super('https://cdn.nba.com', {
			'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
			'accept': 'application/json'
		});
		this.requestTimeoutMs = options.requestTimeoutMs ?? 15000;
		this.cacheRoot = options.cacheRoot || path.resolve('data/raw/nba/pbp');
		if (!Number.isInteger(this.requestTimeoutMs) || this.requestTimeoutMs <= 0) {
			throw new RangeError('requestTimeoutMs must be a positive integer');
		}
	}

	/**
	 * @description Fetches and validates one PBP source within a bounded time.
	 * @param {string} url - Source URL.
	 * @param {boolean} [isHtml=false] - Whether to extract PBP from a game webpage.
	 * @returns {Promise<Object>} A non-empty, schema-valid PBP payload.
	 * @throws {Error} If the source times out, fails validation, or has no plays.
	 */
	async fetchSource(url, isHtml = false) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${this.requestTimeoutMs}ms`)), this.requestTimeoutMs);
		try {
			const response = await fetch(url, {
				signal: controller.signal,
				headers: {
					...this.defaultHeaders,
					accept: isHtml ? 'text/html' : 'application/json',
					referer: 'https://www.nba.com/',
					origin: 'https://www.nba.com'
				}
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			let payload;
			if (isHtml) {
				const html = await response.text();
				const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s);
				const nextData = match ? JSON.parse(match[1]) : null;
				const pageProps = nextData?.props?.pageProps;
				const plays = pageProps?.playByPlay || pageProps?.game?.actions || pageProps?.game?.plays;
				payload = Array.isArray(plays) ? { game: { actions: plays } } : plays;
				if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
					const title = html.match(/<title[^>]*>(.*?)<\/title>/is)?.[1]?.replace(/\s+/g, ' ').trim();
					throw new Error(`NBA game page did not contain embedded play-by-play data${title ? ` (page title: ${title})` : ''}`);
				}
			} else {
				payload = await response.json();
			}
			validateSchema('nba/pbp.json', payload);
			if (!hasNbaPbpActions(payload)) throw new Error('No play-by-play actions available');
			return payload;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * @description Fetches raw NBA Play-by-play payload for a given game ID with fallback mechanism.
	 * Tries the CDN live feed first because only that payload carries the provider's
	 * `action.possession` marker; the game page embeds the same actions without it, so a page
	 * capture silently downgrades a game from measured stints to the possession formula. The
	 * page and Stats API remain fallbacks for environments where the CDN is blocked. A cached page
	 * payload is only reused when it is complete for the game's state: for a game the catalog
	 * already marks final, a snapshot that stops before the fourth period is refetched rather than
	 * trusted, because the page stores whatever was on screen while the game was live.
	 * @param {string} gameId - Game ID (e.g. 0022300001)
	 * @param {string|number} year - Season year
	 * @param {{expectFinal?: boolean}} [options={}] - Set `expectFinal` when the catalog says the game is final.
	 * @returns {Promise<Object>} - Raw PBP JSON payload
	 * @throws {Error} If every source fails, contains no plays, or only returns a partial capture for a final game.
	 */
	async fetchNbaPbp(gameId, year, options = {}) {
		const cleanGameId = String(gameId).trim();
		const expectFinal = options.expectFinal === true;
		const cachePath = path.join(this.cacheRoot, String(year), `${cleanGameId}.json`);

		try {
			const cached = await fs.readFile(cachePath, 'utf-8');
			if (cached && cached.trim().length > 0) {
				const parsed = JSON.parse(cached);
				validateSchema('nba/pbp.json', parsed);
				if (hasNbaPbpActions(parsed) && (!expectFinal || isFinalNbaPbpPayload(parsed))) return parsed;
				if (hasNbaPbpActions(parsed)) {
					console.warn(`[NbaPbpHarvester] ${cleanGameId}: cached capture stops before the final period; refetching.`);
				}
			}
		} catch (e) {
			// Cache miss, proceed to network fetch
		}

		const cdnUrl = `https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_${cleanGameId}.json`;
		const statsUrl = `https://stats.nba.com/stats/playbyplayv3?GameID=${cleanGameId}&StartPeriod=0&EndPeriod=14`;

		const gameUrl = `https://www.nba.com/game/${cleanGameId}/play-by-play`;
		const sources = [cdnUrl, gameUrl, statsUrl];
		const failures = [];
		for (const url of sources) {
			try {
				const payload = await this.fetchSource(url, url === gameUrl);
				if (expectFinal && !isFinalNbaPbpPayload(payload)) {
					throw new Error('payload stops before the final period or carries no final score');
				}
				return payload;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				failures.push(`${url}: ${message}`);
				console.warn(`[NbaPbpHarvester] ${cleanGameId}: ${url} failed: ${message}`);
			}
		}
		throw new Error(`All PBP sources failed for ${cleanGameId}: ${failures.join('; ')}`);
	}
}

/**
 * @description Checks for recorded NBA PBP events rather than box-score player statistics.
 * @param {any} payload - Raw NBA PBP payload.
 * @returns {boolean} Whether the payload contains plays.
 */
export function hasNbaPbpActions(payload) {
	const actions = payload?.game?.actions || payload?.game?.plays || payload?.actions || payload?.plays;
	return (Array.isArray(actions) && actions.length > 0) ||
		(Array.isArray(payload?.resultSets) && payload.resultSets.some(
			set => set.name === 'PlayByPlay' && Array.isArray(set.rowSet) && set.rowSet.length > 0
		));
}

/**
 * @description Fetches NBA PBP using the default harvester configuration.
 * @param {string} gameId - NBA game ID.
 * @param {string|number} year - Season year.
 * @returns {Promise<Object>} Raw PBP payload.
 * @throws {Error} If all PBP sources fail.
 */
export async function fetchNbaPbp(gameId, year) {
	const harvester = new NbaPbpHarvester();
	return harvester.fetchNbaPbp(gameId, year);
}
