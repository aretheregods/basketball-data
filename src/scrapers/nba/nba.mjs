import { HTTPClient, validateSchema } from "#utils";
import fs from "fs/promises";
import path from "path";
import { NbaPbpHarvester } from "./harvesters/NbaPbpHarvester.mjs";

/**
 * @description Mapped NBA box score containing flat nested game data
 * @typedef {Object} NBAGameData
 * @property {string} gameId - Unique identifier for the game
 * @property {Object} homeTeam - The home team data
 * @property {Object} awayTeam - The away team data
 */

export class NBAScraper extends HTTPClient {
	/**
	 * @constructor
	 * @param {Object} [options={}] - Scraper configuration options
	 * @param {'traditional' | 'advanced' | 'pbp'} [options.boxscoreType='traditional'] - The type of box score to fetch (for compliance/compatibility)
	 */
	constructor(options = {}) {
		// Shift the base URL away from stats.nba.com to prevent Akamai timeout blocks
		super(
			'https://www.nba.com',
			{
				'referer': 'https://www.nba.com',
				'origin': 'https://www.nba.com',
				'accept': 'application/json, text/plain, */*',
				'accept-language': 'en-US,en;q=0.9',
				'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
			}
		);
		/** @type {string[]} */
		this.gameSlugs = [];
		/**
		 * @description Game ids the schedule currently marks FINAL. The extract stage uses this to
		 * reject a mid-game PBP page cache for a game that has since finished.
		 * @type {Set<string>}
		 */
		this.finalGameIds = new Set();
		/** @type {'traditional' | 'advanced' | 'pbp'} */
		this.boxscoreType = options.boxscoreType || 'traditional';
		this.pbpHarvester = new NbaPbpHarvester(options);
	}

	/**
	 * @description Fetches NBA play-by-play data using NbaPbpHarvester
	 * @param {string} gameId
	 * @param {string|number} year
	 * @param {{expectFinal?: boolean}} [options={}] - Forwarded completeness expectation.
	 * @returns {Promise<Object>}
	 */
	async fetchPbp(gameId, year, options = {}) {
		return this.pbpHarvester.fetchNbaPbp(gameId, year, options);
	}

	/**
	 * @description Fetches the league schedule for a given season and returns the game slugs.
	 * Filters for valid game ID prefixes: 001 (Preseason), 002 (Regular Season), 004 (Playoffs), 005 (Play-In),
	 * and filters out games that have not yet occurred.
	 * @param {number | string} year - The year (season) for which to fetch data
	 * @returns {Promise<NBAScraper>} - Returns the scraper instance for chaining
	 * @throws {Error} - If the request fails or schema validation fails
	 */
	async getSeasonGameSlugs(year) {
		const scheduleCachePath = path.resolve('data/raw/nba', `schedule_${year}.json`);
		// A later failed read must not leave the previous season's final set in place.
		this.finalGameIds = new Set();
		let data;

		const isCurrentSeason = String(year) === new Date().getFullYear().toString() || Number(year) >= new Date().getFullYear();

		// For current/active season in non-test mode, refresh schedule from live endpoint first
		// so recently completed games are discovered. Fall back to cached schedule on failure.
		if (isCurrentSeason && process.env.NODE_ENV !== 'test') {
			const currentSeasonUrl = `https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json`;
			try {
				data = await this.request(currentSeasonUrl, {}, 2, 2000);
				validateSchema('nba/leaguegamelog.json', data);
				await fs.mkdir(path.dirname(scheduleCachePath), { recursive: true });
				await fs.writeFile(scheduleCachePath, JSON.stringify(data, null, 2), 'utf8');
				console.log(`💾 Updated fresh schedule cache at ${scheduleCachePath}`);
			} catch (fetchErr) {
				console.warn(`⚠️ Could not refresh live schedule for ${year}: ${fetchErr.message}. Falling back to cached schedule...`);
				data = null;
			}
		}

		if (!data) {
			try {
				const cacheContent = await fs.readFile(scheduleCachePath, 'utf8');
				data = JSON.parse(cacheContent);
				console.log(`💾 Loaded cached schedule from ${scheduleCachePath}`);
			} catch (cacheErr) {
				const historicalUrl = `https://data.nba.com/data/10s/v2015/json/mobile_teams/nba/${year}/league/00_full_schedule.json`;
				const currentSeasonUrl = `https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json`;

				try {
					// Try historical URL first
					data = await this.request(historicalUrl, {}, 1, 1000);
				} catch (err) {
					console.log(`⚠️ Historical schedule not found or forbidden for ${year}. Falling back to current season schedule...`);
					try {
						data = await this.request(currentSeasonUrl, {}, 3, 5000);
					} catch (fallbackErr) {
						console.warn(`⚠️ Schedule for ${year} is not available on the network:`, fallbackErr.message || fallbackErr);
						this.gameSlugs = [];
						return this;
					}
				}

				// Validate against JSON schema
				try {
					validateSchema('nba/leaguegamelog.json', data);
				} catch (schemaErr) {
					console.warn(`⚠️ Schedule validation failed for ${year}:`, schemaErr.message || schemaErr);
					this.gameSlugs = [];
					return this;
				}

				// Save to cache
				try {
					await fs.mkdir(path.dirname(scheduleCachePath), { recursive: true });
					await fs.writeFile(scheduleCachePath, JSON.stringify(data, null, 2), 'utf8');
					console.log(`💾 Saved schedule cache to ${scheduleCachePath}`);
				} catch (writeErr) {
					console.warn(`⚠️ Could not write schedule cache:`, writeErr.message);
				}
			}
		}

		/** @type {string[]} */
		const slugs = [];
		const finalGameIds = new Set();
		const validPrefixes = ['001', '002', '004', '005'];
		const now = new Date();

		if (data && Array.isArray(data.lscd)) {
			// Historical schedule format
			for (const monthObj of data.lscd) {
				if (monthObj && monthObj.mscd && Array.isArray(monthObj.mscd.g)) {
					for (const game of monthObj.mscd.g) {
						if (game && game.gid) {
							const gameId = game.gid;
							// Filter out non-game events or other prefixes
							const prefix = gameId.substring(0, 3);
							if (!validPrefixes.includes(prefix)) {
								continue;
							}
							// Filter out games that haven't yet occurred
							const isFuture = (game.st === '1' || game.st === 1) &&
								(!game.stt || !game.stt.toLowerCase().startsWith('final')) &&
								(!game.h?.s && !game.v?.s) &&
								(game.gdte && new Date(game.gdte) > now);
							if (isFuture || game.ppdst === 'P') {
								continue;
							}
							const visitor = (game.v && game.v.ta) ? game.v.ta.toLowerCase() : '';
							const home = (game.h && game.h.ta) ? game.h.ta.toLowerCase() : '';
							if (visitor && home) {
								slugs.push(`${visitor}-vs-${home}-${gameId}`);
							} else {
								slugs.push(`matchup-${gameId}`);
							}
							if (String(game.stt || '').toLowerCase().startsWith('final')) finalGameIds.add(String(gameId));
						}
					}
				}
			}
		} else if (data && data.leagueSchedule && Array.isArray(data.leagueSchedule.gameDates)) {
			// Current season schedule format
			for (const dateObj of data.leagueSchedule.gameDates) {
				if (dateObj && Array.isArray(dateObj.games)) {
					for (const game of dateObj.games) {
						if (game && game.gameId) {
							const gameId = game.gameId;
							// Filter out non-game events or other prefixes
							const prefix = gameId.substring(0, 3);
							if (!validPrefixes.includes(prefix)) {
								continue;
							}
							// Filter out games that haven't yet occurred
							const gameDate = new Date(game.gameDateTimeUTC || game.gameDateUTC || dateObj.gameDate);
							const isFuture = (game.gameStatus === 1) &&
								(!game.gameStatusText || !game.gameStatusText.toLowerCase().startsWith('final')) &&
								(!isNaN(gameDate.getTime()) && gameDate > now);
							if (isFuture || game.postponedStatus === 'Y') {
								continue;
							}
							const visitor = (game.awayTeam && game.awayTeam.teamTricode) ? game.awayTeam.teamTricode.toLowerCase() : '';
							const home = (game.homeTeam && game.homeTeam.teamTricode) ? game.homeTeam.teamTricode.toLowerCase() : '';
							if (visitor && home) {
								slugs.push(`${visitor}-vs-${home}-${gameId}`);
							} else {
								slugs.push(`matchup-${gameId}`);
							}
							if (String(game.gameStatusText || '').toLowerCase().startsWith('final')) finalGameIds.add(String(gameId));
						}
					}
				}
			}
		}

		this.gameSlugs = [...new Set(slugs)];
		this.finalGameIds = finalGameIds;

		return this;
	}

	/**
	 * @description Loads and validates the cached season schedule for catalog transformation.
	 * @param {string|number} year - NBA season year.
	 * @returns {Promise<Object>} Parsed NBA schedule payload.
	 * @throws {Error} If the schedule cache is missing or invalid.
	 */
	async getSeasonSchedule(year) {
		const schedulePath = path.resolve('data/raw/nba', `schedule_${year}.json`);
		const content = await fs.readFile(schedulePath, 'utf8');
		const schedule = JSON.parse(content);
		validateSchema('nba/leaguegamelog.json', schedule);
		return schedule;
	}

	/**
	 * @description Returns the API endpoint for fetching box score data.
	 * @param {string} gameId - The ID of the game
	 * @param {'traditional' | 'advanced'} [type] - The type of box score to fetch
	 * @returns {string} - The endpoint path
	 */
	getGameEndpoint(gameId, type) {
		const resolvedType = type || this.boxscoreType;
		return `/game/${gameId}`;
	}

	/**
	 * @description Returns the complete URL (endpoint + query parameters) for fetching box score data.
	 * @param {string} gameId - The ID of the game
	 * @param {'traditional' | 'advanced'} [type] - The type of box score to fetch
	 * @returns {string} - The full request URL
	 */
	getGameUrl(gameId, type) {
		return `https://www.nba.com/game/${gameId}`;
	}

	/**
	 * @description Universal fetch runner with automatic retry and exponential backoff
	 * @param {string} endpoint - The endpoint or full URL to request
	 * @param {Object} [options={}] - Fetch configuration options
	 * @param {number} [retries=3] - Number of retries on failure
	 * @param {number} [delay=1000] - Initial backoff delay in ms
	 * @returns {Promise<any>} The parsed response data
	 * @throws {Error} If all retries are exhausted or parsing fails
	 */
	async request(endpoint, options = {}, retries = 3, delay = 1000) {
		const url = endpoint.startsWith('http') ? endpoint : `${this.baseUrl}${endpoint}`;
		const isNbaUrl = url.includes('nba.com');
		const originalHeaders = this.defaultHeaders;

		if (!isNbaUrl) {
			this.defaultHeaders = {
				'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
				'accept': 'application/json'
			};
		}

		try {
			if (url.includes('nba.com/game/')) {
				const config = {
					...options,
					signal: options.signal || (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(15000) : undefined),
					headers: {
						'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
						'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
						'accept-language': 'en-US,en;q=0.9',
						...options.headers
					}
				};

				const response = await fetch(url, config);
				if (response.status === 429 || response.status >= 500) {
					if (retries > 0) {
						console.warn(`[HTTP ${ response.status }] Retrying ${ url } in ${ delay }ms... (${ retries } left)`);
						await new Promise( resolve => setTimeout(resolve, delay) );
						return this.request(endpoint, options, retries - 1, delay * 2);
					}
				}

				if (!response.ok) {
					throw new Error(`HTTP Error: ${response.status} ${response.statusText}`);
				}

				const html = await response.text();
				const match = html.match(/<script id=\"__NEXT_DATA__\" type=\"application\/json\">(.*?)<\/script>/s);
				if (!match) {
					throw new Error(`Could not find __NEXT_DATA__ script tag in HTML response from ${url}`);
				}

				const nextData = JSON.parse(match[1]);
				const game = nextData?.props?.pageProps?.game;
				if (!game) {
					throw new Error(`Could not find game pageProps in __NEXT_DATA__ from ${url}`);
				}

				// Return the nested state directly rather than translating it back to clunky legacy structures
				return game;
			}

			return await super.request(endpoint, options, retries, delay);
		} catch (error) {
			if (url.includes('nba.com/game/')) {
				if (retries > 0) {
					console.warn(`[HTTP Error] ${ error.message || error }. Retrying ${ url } in ${ delay }ms... (${ retries } left)`);
					await new Promise( resolve => setTimeout(resolve, delay) );
					return this.request(endpoint, options, retries - 1, delay * 2);
				}
			}
			throw error;
		} finally {
			this.defaultHeaders = originalHeaders;
		}
	}

	/**
	 * @description Fetches the box score for a game, validates it, and returns flat nested game data.
	 * @param {string} gameId - The ID of the game whose box score we need to fetch
	 * @param {'traditional' | 'advanced'} [type] - The type of box score to fetch
	 * @returns {Promise<NBAGameData>} - The flat nested box score game data
	 * @throws {Error} - If the request fails or schema validation fails
	 */
	async getAPIBoxScore(gameId, type) {
		const resolvedType = type || this.boxscoreType;
		const url = this.getGameUrl(gameId, resolvedType);

		const data = await this.request(url, {}, 3, 5000);

		// Validate against JSON schema
		validateSchema('nba/boxscore.json', data);

		return data;
	}

	/**
	 * @description Fetches, validates, and saves a game's box score as JSON to the output directory.
	 * @param {string} gameId - The ID of the game to fetch and save
	 * @param {'traditional' | 'advanced'} [type] - The type of box score to fetch
	 * @param {string} [outputDir='data/JSON/NBA'] - The output directory where the JSON file will be written
	 * @returns {Promise<NBAGameData>} - The box score data saved
	 * @throws {Error} - If the request, schema validation, or writing file fails
	 */
	async scrapeAndSaveBoxScore(gameId, type, outputDir = 'data/JSON/NBA') {
		const resolvedType = type || this.boxscoreType;
		const mappedData = await this.getAPIBoxScore(gameId, resolvedType);

		await fs.mkdir(outputDir, { recursive: true });
		const fileName = `boxscore_${gameId}_${resolvedType}.json`;
		const filePath = path.join(outputDir, fileName);

		await fs.writeFile(filePath, JSON.stringify(mappedData, null, 2), 'utf8');
		return mappedData;
	}
}
