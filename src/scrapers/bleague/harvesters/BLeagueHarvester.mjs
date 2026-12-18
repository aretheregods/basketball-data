import { HTTPClient } from '#utils';
import fs from 'fs/promises';
import path from 'path';
import { findYearShiftedGame, loadPriorSeasonRows } from '../bleague_year_shift.mjs';

/**
 * @description A single B.League B1 schedule entry discovered from the official schedule feed.
 * @typedef {Object} BLeagueScheduleGame
 * @property {string} scheduleKey - Official B.League schedule key (e.g. `506601`)
 * @property {string} homeTeamName - Home team short name as rendered by the schedule feed
 * @property {string} awayTeamName - Away team short name as rendered by the schedule feed
 * @property {string} gameDate - Scheduled calendar date in JST (`YYYY-MM-DD`)
 * @property {boolean} isFinal - True when the schedule fragment reports a final or awarded result
 * @property {boolean} isForfeit - True when the result was awarded rather than played (不戦勝／不戦敗)
 * @property {string|null} sourceStatus - Official status text, retained for audit
 * @property {string} gameState - Normalized scheduled/live/final/forfeit/postponed/cancelled state
 * @property {number|null} homeScore - Official home score when shown
 * @property {number|null} awayScore - Official away score when shown
 * @property {string|null} scheduledStart - Official local tip converted from JST to UTC
 * @property {string} slug - Unified game slug (`{home}-vs-{away}-BLEAGUE{year}_{key}`)
 */

/**
 * @description Rate-limit pause applied between day-scoped schedule requests (milliseconds).
 * @type {number}
 */
const SCHEDULE_REQUEST_DELAY_MS = 100;

/**
 * @description Earliest season start year covered by the official `v2_genius_contexts` payload.
 * @type {number}
 */
const FIRST_SUPPORTED_SEASON = 2021;

/**
 * @description Harvester that discovers B.League B1 fixtures from the official `bleague.jp`
 * schedule JSON feed. It walks every calendar day of the season window (October of `year`
 * through September of `year + 1`) using `tab=1` so only the top division is collected
 * (B.PREMIER from 2026-27; legacy B1 in earlier seasons), then records fixtures that have
 * not reached `FINAL` so the scraper can skip the expensive S3 round-trip for future games.
 */
export class BLeagueHarvester extends HTTPClient {
	/**
	 * @constructor
	 * @param {Object} [scraperInstance] - Parent scraper instance
	 */
	constructor(scraperInstance) {
		super('https://www.bleague.jp');
		this.scraper = scraperInstance;
		/** @type {Set<string>} Schedule keys of fixtures that have not reached a final state */
		this.unplayedGameIds = new Set();
		/**
		 * @description Fixtures refused because the provider advanced their date by exactly one
		 * year past the date the previous season's retained payload already gave the same key.
		 * Retained as evidence of the refusal rather than repaired into the catalog.
		 * @type {Array<Object>}
		 */
		this.yearShiftedGames = [];
		/**
		 * @description Pause applied between day-scoped schedule requests. Tests lower this
		 * to zero so the ~366-day season walk runs near-instantly.
		 * @type {number}
		 */
		this.requestDelayMs = SCHEDULE_REQUEST_DELAY_MS;
		/**
		 * @description Source of the current epoch time in milliseconds. Tests pin this so the
		 * "future fixture" boundary never expires on a real calendar date.
		 * @type {() => number}
		 */
		this.nowMs = () => Date.now();
		/**
		 * @description Fixture dates read from each game's own page, keyed by schedule key, so
		 * a duplicated schedule block costs one page read rather than one per day.
		 * @type {Map<string, string|null>}
		 */
		this.officialDateCache = new Map();
	}

	/**
	 * @description Builds the day-scoped official schedule JSON endpoint.
	 * `tab=1` restricts results to the top division; `event` is intentionally omitted because the site
	 * ignores it and the tab parameter is what drives tier filtering.
	 * @param {number} year - Season start year expected by the official schedule endpoint
	 * @param {number} month - 1-based month of the requested day
	 * @param {number} day - Day of the month
	 * @returns {string} Absolute schedule feed URL
	 */
	buildScheduleUrl(year, month, day) {
		const mon = String(month).padStart(2, '0');
		const dd = String(day).padStart(2, '0');
		return `${this.baseUrl}/schedule/?data_format=json&year=${year}&mon=${mon}&day=${dd}&event=2&club=&tab=1&ha=&fb=&index=500`;
	}

	/**
	 * @description Parses one HTML schedule fragment from `topics[]` into a structured game record.
	 * @param {string} fragment - Raw HTML fragment for a single fixture
	 * @param {string} gameDate - Scheduled date (`YYYY-MM-DD`) in JST
	 * @param {string|number} year - Season start year used to build the unified slug
	 * @returns {BLeagueScheduleGame|null} Parsed game, or null when the fragment is not a game card
	 */
	parseFragment(fragment, gameDate, year) {
		if (typeof fragment !== 'string' || fragment === '') {
			return null;
		}

		const keyMatch = fragment.match(/ScheduleKey=(\d+)/) || fragment.match(/<li class="list-item" id="(\d+)"/);
		if (!keyMatch) {
			return null;
		}

		const names = [...fragment.matchAll(/team-name">([^<]*)</g)].map(match => match[1].trim());
		const homeTeamName = names[0] || '';
		const awayTeamName = names[1] || '';
		const statusMatch = fragment.match(/class="info-scorestate"[\s\S]*?<span[^>]*>([^<]*)<\/span>/);
		const sourceStatus = (statusMatch?.[1] || '').trim();
		// A forfeit is a result, not a game: the provider awards 20-0 and publishes no box
		// score or play-by-play. It is kept as its own state so completion checks that
		// expect played data do not read it as a missing capture.
		const isForfeit = /不戦勝|不戦敗|forfeit|walkover/i.test(sourceStatus);
		const isFinal = isForfeit || /\bFINAL\b|試合終了/.test(sourceStatus);
		const homeScoreMatch = fragment.match(/class="number home-score[^\"]*"[^>]*>\s*<span>(\d+)<\/span>/);
		const awayScoreMatch = fragment.match(/class="number away-score[^\"]*"[^>]*>\s*<span>(\d+)<\/span>/);
		const arena = fragment.match(/class="info-arena"[\s\S]*?<\/div>/)?.[0] || '';
		const timeMatch = arena.match(/<span[^>]*>\s*(\d{1,2}):(\d{2})\s*<\/span>/);
		let scheduledStart = null;
		if (timeMatch) {
			const [, hour, minute] = timeMatch;
			const [dateYear, dateMonth, dateDay] = gameDate.split('-').map(Number);
			scheduledStart = new Date(Date.UTC(dateYear, dateMonth - 1, dateDay, Number(hour) - 9, Number(minute))).toISOString();
		}

		return {
			scheduleKey: keyMatch[1],
			homeTeamName,
			awayTeamName,
			gameDate,
			sourceStatus: sourceStatus || null,
			isFinal,
			isForfeit,
			gameState: isForfeit ? 'forfeit' : isFinal ? 'final' : /延期|postpon/i.test(sourceStatus) ? 'postponed' : /中止|cancel/i.test(sourceStatus) ? 'cancelled' : (homeScoreMatch || awayScoreMatch) ? 'live' : 'scheduled',
			homeScore: homeScoreMatch ? Number(homeScoreMatch[1]) : null,
			awayScore: awayScoreMatch ? Number(awayScoreMatch[1]) : null,
			scheduledStart,
			slug: `${homeTeamName}-vs-${awayTeamName}-BLEAGUE${year}_${keyMatch[1]}`
		};
	}

	/**
	 * @description Returns the mock B1 slugs used in test mode so no network call is made.
	 * @param {string|number} year - Season start year
	 * @returns {string[]} Two representative game slugs
	 */
	getMockSlugs(year) {
		return [
			`nagasaki-velca-vs-seahorses-mikawa-BLEAGUE${year}_20001`,
			`sendai-89ers-vs-yokohama-b-corsairs-BLEAGUE${year}_20002`
		];
	}

	/**
	 * @description Harvests every B1 game slug for a season by iterating the official schedule
	 * feed day by day across the September -> May season window.
	 * @param {string|number} year - The season start year (e.g. `2021`, `2024`)
	 * @returns {Promise<string[]>} List of unified game slugs
	 * @throws {Error} If the season year cannot be parsed as a finite number
	 */
	/**
	 * @description Reads the fixture date the game's own page publishes.
	 *
	 * The day-scoped schedule feed can list one fixture under two days (a stale duplicate of
	 * the round block), so the requested day is not evidence of the game's date. The page the
	 * feed links to is: its title names the round's date, which is what the box score later
	 * agrees with.
	 * @param {string} scheduleKey - Official B.League schedule key
	 * @returns {Promise<string|null>} `YYYY-MM-DD`, or null when the page cannot be read
	 */
	async resolveOfficialGameDate(scheduleKey) {
		if (this.officialDateCache.has(scheduleKey)) return this.officialDateCache.get(scheduleKey);
		if (!this.scraper || typeof this.scraper.fetchGameDetailHtml !== 'function') return null;
		const html = await this.scraper.fetchGameDetailHtml(scheduleKey);
		const date = parseDetailGameDate(html);
		this.officialDateCache.set(scheduleKey, date);
		return date;
	}

	async getSeasonGameSlugs(year) {
		// Test mode: return mock slugs directly to avoid real network calls.
		if (process.env.NODE_ENV === 'test' || (this.scraper && this.scraper.bypassNetwork) || String(year).includes('test') || Number(year) > 2090) {
			this.unplayedGameIds = new Set();
			if (this.scraper) this.scraper.unplayedGameIds = this.unplayedGameIds;
			return this.getMockSlugs(year);
		}

		const seasonStart = Number(year);
		if (!Number.isFinite(seasonStart)) {
			throw new Error(`[BLeagueHarvester] Invalid B.League season year: ${year}`);
		}
		if (seasonStart < FIRST_SUPPORTED_SEASON) {
			console.warn(`⚠️ [BLeagueHarvester] Official v2 payload coverage begins with the ${FIRST_SUPPORTED_SEASON}-22 season; games for ${seasonStart} may be unavailable.`);
		}

		// Compare fixture dates against "today" in JST so future games are never requested.
		const todayJst = new Date(this.nowMs() + (9 * 60 * 60 * 1000)).toISOString().slice(0, 10);
		const schedulePath = this.schedulePath || path.resolve('data/raw/bleague', `schedule_${seasonStart}.json`);
		// A row the provider advanced by a year is refused at capture time instead of being
		// written into the season's payload and filtered later: once its shifted date passes, a
		// loader as-of filter can no longer tell it from a real fixture. The previous season's
		// retained payload is the captured evidence for the unshifted date.
		this.yearShiftedGames = [];
		const priorSeasonEvidence = await loadPriorSeasonRows(schedulePath);
		if (priorSeasonEvidence.rows.length === 0) {
			console.warn(`⚠️ [BLeagueHarvester] No retained schedule_${seasonStart - 1}.json rows; the year-shift guard cannot adjudicate ${seasonStart} rows against a prior season capture.`);
		}
		let cachedSchedule = null;
		try {
			cachedSchedule = JSON.parse(await fs.readFile(schedulePath, 'utf8'));
		} catch {
			// No prior schedule cache is available; harvest the official daily feed.
		}

		// The official schedule endpoint's `year` parameter is the season start year, not
		// the calendar year of the requested day. Requesting calendar year for Jan-Sep made
		// the feed return the following season's fixtures stamped into the current season.
					// The 2026-27 season also begins in September, so include September of seasonStart.
			// B1 league games finish in May; June-August only contain preseason or next-season
			// fixtures and are outside the season window.
			/** @type {Array<{ calendarYear: number, month: number }>} */
			const months = [
				{ calendarYear: seasonStart, month: 9 },
				{ calendarYear: seasonStart, month: 10 },
				{ calendarYear: seasonStart, month: 11 },
				{ calendarYear: seasonStart, month: 12 },
				...Array.from({ length: 5 }, (_, index) => ({ calendarYear: seasonStart + 1, month: index + 1 }))
			];

		/** @type {Map<string, BLeagueScheduleGame>} */
		const discovered = new Map();
		let requestCount = 0;
		let failedRequestCount = 0;

		for (const { calendarYear, month } of months) {
			const daysInMonth = new Date(Date.UTC(calendarYear, month, 0)).getUTCDate();

			for (let day = 1; day <= daysInMonth; day++) {
				const gameDate = `${calendarYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
				try {
					const response = await this.request(this.buildScheduleUrl(seasonStart, month, day), {}, 1, 500);
					requestCount += 1;
					const topics = response && Array.isArray(response.topics) ? response.topics : [];
					for (const fragment of topics) {
						const game = this.parseFragment(fragment, gameDate, seasonStart);
						if (!game) continue;
						const already = discovered.get(game.scheduleKey);
						if (already) {
							// The same fixture under a second day means the feed duplicated its block. Ask
							// the game's page which day it belongs to instead of keeping whichever was seen
							// first, and leave the row alone when the page cannot settle it.
															if (already.gameDate === gameDate) continue;
								const officialDate = await this.resolveOfficialGameDate(game.scheduleKey);
								if (officialDate && officialDate !== already.gameDate) {
									// The feed lists a round on several earlier days. The game page names the
									// actual round date, even when the feed did not list that day explicitly.
									const settled = this.parseFragment(fragment, officialDate, seasonStart);
									discovered.set(game.scheduleKey, settled || { ...game, gameDate: officialDate });
									if (officialDate !== gameDate) {
										console.log(`📅 [BLeagueHarvester] Schedule key ${game.scheduleKey} was listed for ${gameDate}; its own page dates it ${officialDate}, so that date is kept.`);
									}
								} else if (!officialDate) {
									console.warn(`⚠️ [BLeagueHarvester] Schedule key ${game.scheduleKey} is listed on ${already.gameDate} and ${gameDate}, and its page date is unavailable; keeping ${already.gameDate}.`);
								}
								continue;
						}
						const yearShift = findYearShiftedGame(game, priorSeasonEvidence.rows);
						if (yearShift) {
							this.yearShiftedGames.push(yearShift);
							console.log(`⏭️ [BLeagueHarvester] Refusing schedule key ${yearShift.scheduleKey} dated ${yearShift.date}: season ${seasonStart - 1} captured the same game at ${yearShift.priorDate} (${yearShift.priorState ?? 'state unrecorded'}).`);
							continue;
						}
						discovered.set(game.scheduleKey, game);
					}
				} catch (error) {
					failedRequestCount++;
					console.warn(`⚠️ [BLeagueHarvester] Schedule fetch failed for ${gameDate}: ${error.message}`);
				}

				// Gentle pacing: ~366 requests per season, so keep the feed unperturbed.
				if (this.requestDelayMs > 0) {
					await new Promise(resolve => setTimeout(resolve, this.requestDelayMs));
				}
			}

			console.log(`📅 [BLeagueHarvester] Scanned ${month}/${calendarYear}: ${discovered.size} unique B1 games discovered so far.`);
		}

		let schedule;
		if (failedRequestCount === 0 && discovered.size > 0) {
			schedule = {
				source: 'bleague_schedule_json', season: String(seasonStart), retrieved_at: new Date().toISOString(),
				complete: true, data: [...discovered.values()],
			};
			await fs.mkdir(path.dirname(schedulePath), { recursive: true });
			await fs.writeFile(schedulePath, JSON.stringify(schedule, null, 2), 'utf8');
		} else if (failedRequestCount > 0 && Array.isArray(cachedSchedule?.data) && cachedSchedule.data.length > 0) {
			schedule = cachedSchedule;
			console.warn(`⚠️ [BLeagueHarvester] Reusing cached B1 schedule for ${seasonStart} after ${failedRequestCount} daily request failure(s).`);
		} else {
			schedule = {
				source: 'bleague_schedule_json', season: String(seasonStart), retrieved_at: null,
				complete: failedRequestCount === 0, data: [...discovered.values()],
			};
		}
		if (this.scraper) this.scraper.schedule = schedule;

		const slugs = [];
		for (const game of schedule.data) {
			slugs.push(game.slug);

			// Only fixtures whose tip-off is still today-or-later in JST and that never reached
			// FINAL are skipped. Past games are always fetched so a late FINAL marker can never
			// silently drop a completed game from the harvest.
			if (!game.isFinal && game.gameDate >= todayJst) {
				this.unplayedGameIds.add(game.scheduleKey);
			}
		}

		if (this.scraper) this.scraper.unplayedGameIds = this.unplayedGameIds;

		if (this.yearShiftedGames.length > 0) {
			console.warn(`⚠️ [BLeagueHarvester] Refused ${this.yearShiftedGames.length} year-shifted schedule row(s) for season ${seasonStart}; they stay in the prior season's catalog instead of being rewritten.`);
		}

		if (slugs.length === 0) {
			console.warn(`⚠️ [BLeagueHarvester] No B1 games discovered for season ${seasonStart}.`);
			return [];
		}

		console.log(`✅ [BLeagueHarvester] Harvested ${slugs.length} top-division game slugs for season ${seasonStart} (${this.unplayedGameIds.size} still unplayed, ${requestCount} schedule requests).`);
		return slugs;
	}
}

/**
 * @description Extracts the fixture date from a B.League game detail page.
 * @param {string|null} html - Raw `game_detail` HTML
 * @returns {string|null} `YYYY-MM-DD`, or null when the title carries no date
 */
export function parseDetailGameDate(html) {
	const title = /<title>([^<]*)<\/title>/i.exec(String(html ?? ''));
	const match = /(\d{4})\/(\d{2})\/(\d{2})/.exec(title?.[1] ?? '');
	return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

export default BLeagueHarvester;
