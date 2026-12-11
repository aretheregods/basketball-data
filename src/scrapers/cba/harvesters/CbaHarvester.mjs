import fs from 'node:fs/promises';
import path from 'node:path';
import { CbaEncryptedApiClient } from '../CbaEncryptedApiClient.mjs';
import { CbaClubCupClient } from '../CbaClubCupClient.mjs';

/**
 * @description A single CBA schedule entry discovered from the official day feed.
 * @typedef {Object} CbaScheduleGame
 * @property {string} scheduleId - Official CBA schedule ID (e.g. `100110420`)
 * @property {string} homeTeamId - Official home team ID
 * @property {string} visitingTeamId - Official visiting team ID
 * @property {string} homeTeamName - Chinese home team name (sponsor branding varies per season)
 * @property {string} visitingTeamName - Chinese visiting team name
 * @property {number|null} homeScore - Official home score (null before the game is final)
 * @property {number|null} visitingScore - Official visiting score (null before the game is final)
 * @property {string} gameDate - Scheduled calendar date in `YYYY-MM-DD`
 * @property {string|null} scheduledStart - Tip-off instant in ISO 8601 UTC, or null when
 *   the feed publishes no time for the fixture
 * @property {number} status - Game status (1 scheduled, 2 live, 4 final)
 * @property {number} matchTypeId - Official schedule match type
 * @property {string} matchTypeName - Official schedule type or tournament label
 * @property {string} competitionId - Competition catalog key (`cba` or `cba_club_cup`)
 * @property {string|null} eventName - Special event name, when applicable
 * @property {boolean} isSpecialEvent - Whether this is an in-season special event
 * @property {boolean} isFinal - True when the feed reports a final state (status 4)
 * @property {string} slug - Unified game slug (`{home}-vs-{away}-CBA{year}_{scheduleId}`)
 */

/**
 * @description Rate-limit pause applied between day-scoped schedule requests (milliseconds).
 * @type {number}
 */
const DAY_REQUEST_DELAY_MS = 100;

/**
 * @description Earliest season start year supported by the official CBA data-server API.
 * @type {number}
 */
const FIRST_SUPPORTED_SEASON = 2015;

/**
 * @description Regular-season and playoff match types. Explicitly identified CBA Club Cup games
 * are included separately; other tournament/exhibition and All-Star fixtures remain excluded.
 * @type {Set<number>}
 */
const COLLECTED_MATCH_TYPES = new Set([1, 2]);

/** China Standard Time is a fixed UTC+8 offset; the feed states no zone of its own. */
const CHINA_UTC_OFFSET_MINUTES = 8 * 60;

/**
 * @description Converts the day feed's local tip-off into the instant the catalog stores.
 * The value is `YYYY-MM-DD HH:MM:SS` wall-clock time in Asia/Shanghai, which has no
 * daylight saving, so the offset is constant. Anything shorter than a full date and time
 * is refused instead of guessed.
 * @param {unknown} value - Raw `scheduleTime` value
 * @returns {string|null} ISO 8601 instant, or null when the feed publishes no usable time
 */
export function cbaScheduledStart(value) {
	const text = String(value ?? '').trim();
	const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
	if (!match) return null;
	const [, year, month, day, hour, minute, second] = match;
	const wallClock = Date.UTC(
		Number(year), Number(month) - 1, Number(day),
		Number(hour), Number(minute), Number(second ?? 0)
	);
	const instant = new Date(wallClock - CHINA_UTC_OFFSET_MINUTES * 60_000);
	return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
}

/**
 * @description Harvester that discovers CBA fixtures from the official `data-server.cbaleague.com`
 * schedule feeds. It month-pre-filters calendar days that host games, then walks only those days
 * through `/schedules/day`, keeping regular season (1) and playoff (2) games for the
 * October(`year`) -> September(`year + 1`) season window. Discovered game metadata is propagated
 * to the parent scraper as `gameIndex` so box score requests resolve team names/IDs/scores and
 * play status without any extra API round-trips.
 */
export class CbaHarvester extends CbaEncryptedApiClient {
	/**
	 * @constructor
	 * @param {Object} [scraperInstance] - Parent scraper instance
	 */
	constructor(scraperInstance) {
		super('https://data-server.cbaleague.com/api', { 'isEncrypt': 'no' });
		this.scraper = scraperInstance;
		/** @type {CbaClubCupClient} Separate official API for Club Cup schedules */
		this.clubCupClient = new CbaClubCupClient();
		/** @type {Set<string>} Schedule IDs of fixtures that have not reached a final state */
		this.unplayedGameIds = new Set();
		/** @type {Map<string, CbaScheduleGame>} Schedule ID -> harvested game metadata */
		this.gameIndex = new Map();
		/**
		 * @description Pause applied between day-scoped schedule requests. Tests lower this
		 * to zero so the day walk runs near-instantly.
		 * @type {number}
		 */
		this.requestDelayMs = DAY_REQUEST_DELAY_MS;
	}

	/**
	 * @description Builds the month-scoped schedule endpoint used to pre-filter days that host games.
	 * @param {number} year - Calendar year of the requested month
	 * @param {number} month - 1-based month of the requested day
	 * @returns {string} Absolute month schedule endpoint path
	 */
	buildMonthUrl(year, month) {
		return `/schedules/month?year=${year}&month=${month}`;
	}

	/**
	 * @description Builds the day-scoped schedule endpoint listing every game of one calendar day.
	 * @param {string} day - Calendar day (`YYYY-MM-DD`)
	 * @returns {string} Absolute day schedule endpoint path
	 */
	buildDayUrl(day) {
		return `/schedules/day?day=${day}&auto=0`;
	}

	/**
	 * @description Parses one raw day-feed game record into a structured schedule entry.
	 * Regular-season and playoff games plus records from the dedicated Club Cup endpoint enter the harvest.
	 * @param {any} raw - Raw game record from `/schedules/day`
	 * @param {string|number} seasonYear - Season start year used to build the unified slug
	 * @param {{sourceCompetition?: 'cba'|'cba_club_cup'}} [options] - Known competition for a dedicated source endpoint
	 * @returns {CbaScheduleGame|null} Parsed game, or null when the record is not an in-scope game
	 */
	parseScheduleGame(raw, seasonYear, options = {}) {
		if (!raw || typeof raw !== 'object') {
			return null;
		}
		const typeText = [raw.competitionName, raw.competition_name, raw.competition, raw.matchTypeName, raw.match_type_name, raw.matchType, raw.scheduleTypeName, raw.groupName, raw.gameTypeName, raw.game_type_name, raw.tournamentName, raw.tournament_name, raw.eventName, raw.event_name, raw.matchName, raw.match_name, raw.seriesName, raw.roundName, raw.round_name, raw.roundDesc, raw.round_desc, raw.title, raw.name]
			.filter(value => value !== null && value !== undefined).join(' ');
		const scheduleDate = String(raw.scheduleTime ?? '').slice(0, 10);
		const isClubCup = options.sourceCompetition === 'cba_club_cup' || Number(raw.matchTypeId) === 62 || /俱乐部杯|club\s*cup/i.test(typeText);
		if (!COLLECTED_MATCH_TYPES.has(Number(raw.matchTypeId)) && !isClubCup) {
			return null;
		}
		const scheduleId = String(raw.scheduleId ?? '').trim();
		if (!scheduleId) {
			return null;
		}
		const homeTeamName = String(raw.homeTeamName ?? '').trim();
		const visitingTeamName = String(raw.visitingTeamName ?? '').trim();
		const status = Number(raw.status);
		const gameDate = scheduleDate;

		return {
			scheduleId,
			homeTeamId: String(raw.homeTeamId ?? ''),
			visitingTeamId: String(raw.visitingTeamId ?? ''),
			homeTeamName,
			visitingTeamName,
			homeScore: raw.homeTeamScore ?? null,
			visitingScore: raw.visitingTeamScore ?? null,
			gameDate,
			scheduledStart: cbaScheduledStart(raw.scheduleTime),
			status: Number.isFinite(status) ? status : null,
			matchTypeId: Number(raw.matchTypeId),
			competitionId: isClubCup ? 'cba_club_cup' : 'cba',
			eventName: isClubCup ? 'CBA Club Cup' : null,
			isSpecialEvent: isClubCup,
			matchTypeName: typeText.trim(),
			isFinal: status === 4,
			slug: `${homeTeamName}-vs-${visitingTeamName}-CBA${seasonYear}_${scheduleId}`
		};
	}

	/**
	 * @description Returns the mock CBA slugs used in test mode so no network call is made.
	 * Team names are real Chinese CBA names so `config/cba_team_mappings.json` resolves them.
	 * @param {string|number} year - Season start year
	 * @returns {string[]} Two representative game slugs
	 */
	getMockSlugs(year) {
		return [
			`广东东阳光-vs-辽宁本钢-CBA${year}_20001`,
			`浙江稠州金租-vs-新疆伊力特-CBA${year}_20002`
		];
	}

	/**
	 * @description Harvests every regular season and playoff CBA game for a season by month
	 * pre-filtering game days across the October -> September season window, then walking only
	 * those days through the day feed.
	 * @param {string|number} year - The season start year (e.g. `2024` = the 2024-25 season)
	 * @returns {Promise<string[]>} List of unified game slugs
	 * @throws {Error} If the season year cannot be parsed as a finite number
	 */
	async getSeasonGameSlugs(year) {
		// Test mode: return mock slugs directly to avoid real network calls.
		if (process.env.NODE_ENV === 'test' || (this.scraper && this.scraper.bypassNetwork) || String(year).includes('test') || Number(year) > 2090) {
			this.unplayedGameIds = new Set();
			this.gameIndex = new Map();
			if (this.scraper) {
				this.scraper.unplayedGameIds = this.unplayedGameIds;
				this.scraper.gameIndex = this.gameIndex;
			}
			return this.getMockSlugs(year);
		}

		const seasonStart = Number(year);
		if (!Number.isFinite(seasonStart)) {
			throw new Error(`[CbaHarvester] Invalid CBA season year: ${year}`);
		}
		if (seasonStart < FIRST_SUPPORTED_SEASON) {
			console.warn(`⚠️ [CbaHarvester] Official CBA data-server coverage begins with the ${FIRST_SUPPORTED_SEASON}-16 season; games for ${seasonStart} may be unavailable.`);
		}

		/** @type {Array<{ year: number, month: number }>} */
		const months = [
			{ year: seasonStart, month: 10 },
			{ year: seasonStart, month: 11 },
			{ year: seasonStart, month: 12 },
			...Array.from({ length: 9 }, (_, index) => ({ year: seasonStart + 1, month: index + 1 }))
		];

		/** @type {Map<string, CbaScheduleGame>} */
		const discovered = new Map();
		const sourceResponses = [];
		const sourceFailures = [];
		let requestCount = 0;

		for (const { year: calendarYear, month } of months) {
			// Month pre-filter: only days whose month response carries games are walked.
			/** @type {string[]} */
			let days = [];
			try {
				const monthRows = await this.request(this.buildMonthUrl(calendarYear, month), {}, 1, 500);
				requestCount += 1;
				sourceResponses.push({ provider: 'cbaleague', endpoint: 'month', year: calendarYear, month, sourceRows: Array.isArray(monthRows) ? monthRows.length : 0 });
				days = (Array.isArray(monthRows) ? monthRows : [])
					.filter(row => row && row.scheduleNum)
					.map(row => String(row.scheduleTime ?? '').slice(0, 10))
					.filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day));
			} catch (error) {
				console.warn(`⚠️ [CbaHarvester] Month schedule fetch failed for ${month}/${calendarYear}: ${error.message}`);
				sourceFailures.push({ provider: 'cbaleague', endpoint: 'month', year: calendarYear, month, error: error.message });
			}
			days = [...new Set(days)].sort();

			for (const day of days) {
				try {
					const dayGames = await this.request(this.buildDayUrl(day), {}, 1, 500);
					requestCount += 1;
					sourceResponses.push({ provider: 'cbaleague', endpoint: 'day', date: day, sourceRows: Array.isArray(dayGames) ? dayGames.length : 0 });
					for (const raw of Array.isArray(dayGames) ? dayGames : []) {
						const game = this.parseScheduleGame(raw, seasonStart);
						if (!game || discovered.has(game.scheduleId)) {
							continue;
						}
						discovered.set(game.scheduleId, game);
					}
				} catch (error) {
					console.warn(`⚠️ [CbaHarvester] Day schedule fetch failed for ${day}: ${error.message}`);
					sourceFailures.push({ provider: 'cbaleague', endpoint: 'day', date: day, error: error.message });
				}

				// Gentle pacing keeps the official data-server unperturbed.
				if (this.requestDelayMs > 0) {
					await new Promise(resolve => setTimeout(resolve, this.requestDelayMs));
				}
			}

			// The Club Cup is served from a separate API host; its current feed uses matchTypeId 14,
			// while the main schedule can identify Cup games with matchTypeId 62.
			// Its month feed includes zero-game dates, so only days with a positive count
			// need to be walked.
			try {
				const monthRows = await this.clubCupClient.request(this.buildMonthUrl(calendarYear, month), {}, 1, 500);
				requestCount += 1;
				sourceResponses.push({ provider: 'cbaleague-club-cup', endpoint: 'month', year: calendarYear, month, sourceRows: Array.isArray(monthRows) ? monthRows.length : 0 });
				const cupDays = [...new Set((Array.isArray(monthRows) ? monthRows : [])
					.filter(row => Number(row?.scheduleNum) > 0)
					.map(row => String(row.scheduleTime ?? '').slice(0, 10))
					.filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day)))].sort();
				for (const day of cupDays) {
					try {
						const dayGames = await this.clubCupClient.request(this.buildDayUrl(day), {}, 1, 500);
						requestCount += 1;
						sourceResponses.push({ provider: 'cbaleague-club-cup', endpoint: 'day', date: day, sourceRows: Array.isArray(dayGames) ? dayGames.length : 0 });
						for (const raw of Array.isArray(dayGames) ? dayGames : []) {
							const game = this.parseScheduleGame(raw, seasonStart, { sourceCompetition: 'cba_club_cup' });
							if (game && game.competitionId === 'cba_club_cup' && !discovered.has(game.scheduleId)) {
								discovered.set(game.scheduleId, game);
							}
						}
					} catch (error) {
						console.warn(`⚠️ [CbaHarvester] Club Cup day schedule fetch failed for ${day}: ${error.message}`);
						sourceFailures.push({ provider: 'cbaleague-club-cup', endpoint: 'day', date: day, error: error.message });
					}
					if (this.requestDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.requestDelayMs));
				}
			} catch (error) {
				console.warn(`⚠️ [CbaHarvester] Club Cup month schedule fetch failed for ${month}/${calendarYear}: ${error.message}`);
				sourceFailures.push({ provider: 'cbaleague-club-cup', endpoint: 'month', year: calendarYear, month, error: error.message });
			}

			console.log(`📅 [CbaHarvester] Scanned ${month}/${calendarYear}: ${discovered.size} unique CBA games discovered so far.`);
		}

		const slugs = [];
		for (const game of discovered.values()) {
			slugs.push(game.slug);

			// Any fixture that never reached the final state (scheduled or live at harvest
			// time) is skipped by the extract stage; a later re-run re-classifies it.
			if (!game.isFinal) {
				this.unplayedGameIds.add(game.scheduleId);
			}
		}
		if (sourceFailures.length > 0) {
			throw new Error(`[CbaHarvester] Schedule snapshot is incomplete: ${sourceFailures.length} official source request(s) failed. ${JSON.stringify(sourceFailures)}`);
		}

		this.gameIndex = discovered;
		await this.saveScheduleSnapshot([...discovered.values()], seasonStart, new Date().toISOString(), sourceResponses);
		if (this.scraper) {
			this.scraper.unplayedGameIds = this.unplayedGameIds;
			this.scraper.gameIndex = discovered;
		}

		if (slugs.length === 0) {
			console.warn(`⚠️ [CbaHarvester] No CBA games discovered for season ${seasonStart}.`);
			return [];
		}

		console.log(`✅ [CbaHarvester] Harvested ${slugs.length} CBA game slugs for season ${seasonStart} (${this.unplayedGameIds.size} still unplayed, ${requestCount} schedule requests).`);
		return slugs;
	}

	/** Persist a dated raw snapshot of official schedule metadata for reproducible transforms. */
	async saveScheduleSnapshot(games, seasonStart, capturedAt = new Date().toISOString(), sourceResponses = []) {
		const directory = path.resolve('data/raw/cba/schedule', String(seasonStart));
		await fs.mkdir(directory, { recursive: true });
		const safeTimestamp = capturedAt.replaceAll(':', '-').replaceAll('.', '-');
		const filePath = path.join(directory, `official_${safeTimestamp}.json`);
		const snapshot = {
			provider: 'cbaleague.com',
			seasonStart: Number(seasonStart),
			capturedAt,
			games,
			sourceResponses,
		};
		await fs.writeFile(filePath, JSON.stringify(snapshot, null, 2), 'utf8');
		return filePath;
	}
}

export default CbaHarvester;
