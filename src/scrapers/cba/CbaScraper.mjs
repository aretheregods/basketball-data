import fs from 'fs/promises';
import path from 'path';
import { CbaEncryptedApiClient } from './CbaEncryptedApiClient.mjs';
import { cbaPlayersFromListRows, detectCbaDeletedBreakRows, normalizeCbaListRow } from './pbp/CbaPbpTransformer.mjs';
import { CbaHarvester } from './harvesters/CbaHarvester.mjs';
import { CbaClubCupClient } from './CbaClubCupClient.mjs';
import { parseCbaGame, createUnplayedSkeleton } from './parsers/CbaParser.mjs';

/**
 * @description Official CBA data-server API base URL.
 * @type {string}
 */
const CBA_API_BASE = 'https://data-server.cbaleague.com/api';

/**
 * @description Identifies Club Cup records from the official match type or event labels.
 * @param {Record<string, any>} source - Schedule or base-info record
 * @returns {boolean} Whether the record belongs to the CBA Club Cup
 */
function isCbaClubCupRecord(source) {
	const name = [source.competitionName, source.competition_name, source.competition, source.matchTypeName, source.match_type_name, source.matchType, source.scheduleTypeName, source.groupName, source.gameTypeName, source.game_type_name, source.tournamentName, source.tournament_name, source.eventName, source.event_name, source.matchName, source.match_name, source.seriesName, source.roundName, source.round_name, source.roundDesc, source.round_desc, source.title, source.name]
		.filter(value => value !== null && value !== undefined).join(' ');
	return Number(source.matchTypeId) === 62 || /俱乐部杯|club\s*cup/i.test(name);
}

/**
 * @description Parsed components of a unified CBA game identifier.
 * @typedef {Object} CbaGameIdParts
 * @property {string} competitionId - Always `cba`
 * @property {string} seasonCode - Four digit season start year (e.g. `2024`)
 * @property {string} gameCode - Official schedule ID (e.g. `100110420`)
 * @property {string} yearPrefix - Alias of `seasonCode` used by the extract stage
 * @property {string} scheduleKey - Official schedule ID (alias of `gameCode`)
 */

/**
 * @description Mock player stat line used to build test-mode box scores.
 * @typedef {Object} CbaMockPlayerSpec
 * @property {string} playerId - Mock player ID
 * @property {string} playerName - Mock Chinese player name (mirrors `cnAlias`)
 * @property {string} min - `MM:SS` played clock
 * @property {number} pts - Points
 * @property {number} fgm - Field goals made
 * @property {number} fga - Field goals attempted
 * @property {number} fg3m - Three pointers made
 * @property {number} fg3a - Three pointers attempted
 * @property {number} ftm - Free throws made
 * @property {number} fta - Free throws attempted
 * @property {number} oreb - Offensive rebounds
 * @property {number} dreb - Defensive rebounds
 * @property {number} ast - Assists
 * @property {number} stl - Steals
 * @property {number} blk - Blocks
 * @property {number} tov - Turnovers
 * @property {number} pf - Personal fouls
 * @property {number} plusMinus - Plus/minus
 */

/**
 * @description Builds one mock unified player entry for test mode box scores.
 * @param {CbaMockPlayerSpec} spec - Mock player stat line
 * @returns {Object} Unified player entry
 */
function mockPlayer(spec) {
	return {
		playerId: spec.playerId,
		playerName: spec.playerName,
		statistics: {
			min: spec.min,
			pts: spec.pts,
			fgm: spec.fgm,
			fga: spec.fga,
			fg3m: spec.fg3m,
			fg3a: spec.fg3a,
			ftm: spec.ftm,
			fta: spec.fta,
			oreb: spec.oreb,
			dreb: spec.dreb,
			reb: spec.oreb + spec.dreb,
			ast: spec.ast,
			stl: spec.stl,
			blk: spec.blk,
			tov: spec.tov,
			pf: spec.pf,
			plus_minus: spec.plusMinus
		}
	};
}

/**
 * @class CbaScraper
 * @description Standalone scraper for China's CBA (Chinese Basketball Association).
 *
 * Game data comes from the official CBA infrastructure only:
 * 1. Schedule/meta: `/schedules/month` + `/schedules/day` feeds harvested by `CbaHarvester`
 *    (team names/IDs/scores/status land in `gameIndex`, so box score requests cost zero
 *    extra metadata round-trips; `baseInfo` + day lookup is the standalone fallback).
 * 2. Box scores: POST `/player-match-datas/data-count` with the official schedule ID.
 *
 * English aggregator mirrors (RealGM/Proballers) are intentionally NOT used: they are
 * Cloudflare-gated, carry English team identity, and live in a second identity space.
 *
 * `request()` returns the unified box score shape shared by all leagues, so the raw cache
 * written by the extract stage already holds normalized data.
 */
export class CbaScraper extends CbaEncryptedApiClient {
	/**
	 * @constructor
	 * @param {Object} [options={}] - Scraper options
	 * @param {string} [options.boxscoreType='traditional'] - Box score metric type
	 */
	constructor(options = {}) {
		super(CBA_API_BASE, { 'isEncrypt': 'no', 'content-type': 'application/json' });
		this.options = options;
		this.harvester = new CbaHarvester(this);
		/** @type {CbaClubCupClient} Official Club Cup box score and play-by-play client */
		this.clubCupClient = this.harvester.clubCupClient;
		this.gameSlugs = [];
		/** @type {Set<string>} Schedule IDs of fixtures that have not reached a final state */
		this.unplayedGameIds = new Set();
		/** @type {Map<string, Object>} Schedule ID -> harvest-time game metadata */
		this.gameIndex = new Map();
		this.bypassNetwork = process.env.NODE_ENV === 'test';
	}

	/**
	 * @description Fetches all CBA game slugs/IDs for a given season.
	 * @param {string|number} year - The season start year
	 * @returns {Promise<string[]>} List of game slugs
	 */
	async getSeasonGameSlugs(year) {
		const slugs = await this.harvester.getSeasonGameSlugs(year);
		this.gameSlugs = slugs;
		return slugs;
	}

	/**
	 * @description Parses the season code and official schedule ID from a unified game ID.
	 * Game IDs are formatted as `CBA{year}_{scheduleId}` (e.g. `CBA2024_100110420`).
	 * @param {string} gameId - Unified game identifier
	 * @returns {CbaGameIdParts} Parsed game identifier parts
	 */
	parseGameId(gameId) {
		const clean = String(gameId || '').trim();
		const parts = clean.split('_');
		const keyPart = parts[0] || '';
		const gameCode = parts[1] || '';

		const segmentMatch = keyPart.match(/CBA(\d{4})/i);
		const seasonCode = segmentMatch ? segmentMatch[1] : String(new Date().getFullYear());

		return {
			competitionId: 'cba',
			seasonCode,
			gameCode,
			yearPrefix: seasonCode,
			scheduleKey: gameCode
		};
	}

	/**
	 * @description Returns the official `gameReport` page URL for a game ID (used for logging
	 * and as the human-readable source link).
	 * @param {string} gameId - Unified game identifier
	 * @returns {string} Absolute game report URL
	 */
	getGameEndpoint(gameId) {
		const { scheduleKey } = this.parseGameId(gameId);
		return `https://www.cbaleague.com/data/#/gameReport?scheduleId=${scheduleKey}`;
	}

	/**
	 * @description Returns the game ID itself, matching the convention used by the other
	 * standalone league scrapers where `request()` is driven directly by the game ID.
	 * @param {string} gameId - Unified game identifier
	 * @returns {string} The game ID
	 */
	getGameUrl(gameId) {
		return gameId;
	}

	/**
	 * @description Fetches the official `data-count` box score payload for a schedule ID.
	 * @param {string|number} scheduleId - Official CBA schedule ID
	 * @returns {Promise<Object|null>} Parsed payload, or null when unavailable/not an object
	 */
	async fetchBoxPayload(scheduleId) {
		try {
			const client = this.getGameApiClient(scheduleId);
			const payload = await client.request('/player-match-datas/data-count', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ scheduleId: String(scheduleId) })
			}, 2, 1000);
			return (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : null;
		} catch (error) {
			console.warn(`⚠️ [CbaScraper] data-count fetch failed for ${scheduleId}: ${error.message}`);
			return null;
		}
	}

	/**
	 * @description Selects the official API host associated with a harvested game.
	 * @param {string|number} scheduleId - Official CBA schedule ID
	 * @returns {CbaHarvester|CbaClubCupClient} Low-level API client for game endpoints
	 */
	getGameApiClient(scheduleId) {
		const game = this.gameIndex instanceof Map ? this.gameIndex.get(String(scheduleId)) : null;
		// `CbaScraper.request()` is intentionally the unified box-score entrypoint. Game API
		// endpoints must use the dedicated low-level client or their URLs are misread as game IDs.
		return game?.competitionId === 'cba_club_cup' ? this.clubCupClient : this.harvester;
	}

	/**
	 * @description Resolves game metadata (team names/IDs, official scores, date, status).
	 * Prefers the harvest-time `gameIndex` (zero requests) and falls back to
	 * `baseInfo/{scheduleId}` plus a day-feed status lookup for standalone `request()` runs.
	 * @param {string|number} scheduleId - Official CBA schedule ID
	 * @returns {Promise<Object>} Game metadata (status is null when it could not be resolved)
	 */
	async fetchGameMeta(scheduleId) {
		const key = String(scheduleId);
		const indexed = (this.gameIndex instanceof Map) ? this.gameIndex.get(key) : null;
		if (indexed) {
			return indexed;
		}

		/** @type {import('./parsers/CbaParser.mjs').CbaGameMeta} */
		const meta = {
			scheduleId: key,
			status: null,
			homeTeamId: '',
			awayTeamId: '',
			homeTeamName: '',
			awayTeamName: '',
			homeScore: null,
			awayScore: null,
			gameDate: '',
			matchTypeId: null,
			competitionId: 'cba',
			eventName: null,
			isSpecialEvent: false
		};

		const apiClient = this.getGameApiClient(key);
		try {
			const info = await apiClient.request(`/team-match-datas/getMatchDataReport/baseInfo/${key}`, {}, 1, 500);
			if (info && typeof info === 'object') {
				meta.homeTeamId = String(info.hostTeamId ?? '');
				meta.awayTeamId = String(info.guestTeamId ?? '');
				meta.homeTeamName = String(info.hostTeamName ?? '');
				meta.awayTeamName = String(info.guestTeamName ?? '');
				meta.homeScore = info.hostScore ?? null;
				meta.awayScore = info.guestScore ?? null;
				meta.gameDate = String(info.scheduleTime ?? '').slice(0, 10);
				meta.matchTypeId = Number.isFinite(Number(info.matchTypeId)) ? Number(info.matchTypeId) : null;
				meta.isSpecialEvent = isCbaClubCupRecord(info);
				meta.competitionId = meta.isSpecialEvent ? 'cba_club_cup' : 'cba';
				meta.eventName = meta.isSpecialEvent ? 'CBA Club Cup' : null;
			}
		} catch (error) {
			console.warn(`⚠️ [CbaScraper] baseInfo lookup failed for ${key}: ${error.message}`);
		}

		// Without a harvest-time index the final-state gate comes from the day feed.
		if (meta.gameDate) {
			try {
				const dayGames = await apiClient.request(`/schedules/day?day=${meta.gameDate}&auto=0`, {}, 1, 500);
				const found = Array.isArray(dayGames)
					? dayGames.find(game => game && String(game.scheduleId) === key)
					: null;
				if (found && found.status !== null && found.status !== undefined) {
					meta.status = Number(found.status);
					meta.matchTypeId = Number.isFinite(Number(found.matchTypeId)) ? Number(found.matchTypeId) : meta.matchTypeId;
					meta.isSpecialEvent = isCbaClubCupRecord(found);
					meta.competitionId = meta.isSpecialEvent ? 'cba_club_cup' : 'cba';
					meta.eventName = meta.isSpecialEvent ? 'CBA Club Cup' : null;
				}
			} catch (error) {
				console.warn(`⚠️ [CbaScraper] Day status lookup failed for ${key}: ${error.message}`);
			}
		}

		return meta;
	}

	/**
	 * @description Resolves the unified box score for a game ID.
	 * Order: mock (test mode) -> metadata gate -> raw payload side-cache -> official
	 * `data-count` POST -> unplayed skeleton.
	 * @param {string} url - Unified game ID (the extract stage passes `getGameUrl()` output)
	 * @param {Object} [options] - Unused request options, kept for API parity
	 * @param {number} [retries] - Unused retry hint, kept for API parity
	 * @param {number} [delay] - Unused delay hint, kept for API parity
	 * @returns {Promise<Object>} Unified box score object
	 */
	async request(url, options = {}, retries = 3, delay = 1000) {
		const gameId = url;
		const { yearPrefix, scheduleKey } = this.parseGameId(gameId);

		// Test mode bypasses the network entirely.
		if (this.bypassNetwork) {
			return this.getMockUnifiedBoxScore(gameId);
		}

		if (!scheduleKey) {
			console.warn(`⚠️ [CbaScraper] Unable to derive a schedule ID from game ID ${gameId}. Returning unplayed skeleton.`);
			return createUnplayedSkeleton(gameId, yearPrefix);
		}

		// 1. Game metadata: harvest-time day feed first (zero requests), baseInfo fallback.
		let meta = null;
		try {
			meta = await this.fetchGameMeta(scheduleKey);
		} catch (error) {
			console.warn(`⚠️ [CbaScraper] Metadata lookup failed for ${scheduleKey}: ${error.message}`);
		}

		if (meta && meta.status !== null && meta.status !== undefined && Number(meta.status) !== 4) {
			console.log(`⏭️ [CbaScraper] Game ${scheduleKey} has not finished (status ${meta.status}). Returning unplayed skeleton.`);
			return createUnplayedSkeleton(gameId, yearPrefix, meta);
		}

		// 2. Side-cache lives in a subdirectory so the flat `data/raw/<league>/<year>` scan
		// performed by the transform stage never picks these files up as games.
		const cacheDir = path.resolve('data/raw/cba', String(yearPrefix), 'payloads');
		await fs.mkdir(cacheDir, { recursive: true });
		const payloadCachePath = path.join(cacheDir, `${scheduleKey}.json`);

		let payload = null;
		let fromCache = false;
		try {
			const stats = await fs.stat(payloadCachePath);
			if (stats.size > 0) {
				payload = JSON.parse(await fs.readFile(payloadCachePath, 'utf8'));
				fromCache = true;
				console.log(`⏭️ [CbaScraper] Payload cache found for game ${scheduleKey}. Reading from disk...`);
			}
		} catch (error) {
			payload = null;
		}

		if (!payload || typeof payload !== 'object') {
			payload = await this.fetchBoxPayload(scheduleKey);
		}

		if (!payload || typeof payload !== 'object') {
			console.warn(`⚠️ [CbaScraper] No payload available for ${scheduleKey}. Returning unplayed skeleton.`);
			return createUnplayedSkeleton(gameId, yearPrefix, meta);
		}

		let boxscore;
		try {
			boxscore = parseCbaGame(payload, gameId, yearPrefix, meta);
		} catch (error) {
			console.error(`❌ [CbaScraper] Failed to parse payload for ${gameId}: ${error.message}`);
			return createUnplayedSkeleton(gameId, yearPrefix, meta);
		}

		// Cache only finished games with real player rows so live/partial payloads
		// (and forfeits that only carry the team summary row) are never persisted.
		if (!fromCache && meta && meta.status !== null && Number(meta.status) === 4 &&
			boxscore.homeTeam.players.length > 0 && boxscore.awayTeam.players.length > 0) {
			await fs.writeFile(payloadCachePath, JSON.stringify(payload), 'utf8');
			console.log(`💾 [CbaScraper] Saved raw data-count payload to ${payloadCachePath}`);
		}

		return boxscore;
	}

	/**
	 * @description Resolves the home/away team IDs for a schedule ID. The harvest-time
	 * `gameIndex` is authoritative and costs zero requests; standalone runs without a harvest
	 * fall back to the roster endpoint (`getPlayersByScheduleId`), whose `hostPlayers` /
	 * `guestPlayers` arrays each carry the side's `teamCbaId`.
	 * @param {string} scheduleKey - Official CBA schedule ID
	 * @returns {Promise<{homeTeamId: string|null, awayTeamId: string|null}>} Team IDs (null when unresolvable)
	 */
	async fetchTeamIds(scheduleKey) {
		const indexed = (this.gameIndex instanceof Map) ? this.gameIndex.get(String(scheduleKey)) : null;
		if (indexed && (indexed.homeTeamId || indexed.visitingTeamId)) {
			return {
				homeTeamId: indexed.homeTeamId ? String(indexed.homeTeamId) : null,
				awayTeamId: indexed.visitingTeamId ? String(indexed.visitingTeamId) : null
			};
		}

		try {
			const roster = await this.getGameApiClient(scheduleKey).request(`/schedules/getPlayersByScheduleId/${scheduleKey}`, {}, 1, 500);
			const host = Array.isArray(roster?.hostPlayers) ? roster.hostPlayers : [];
			const guest = Array.isArray(roster?.guestPlayers) ? roster.guestPlayers : [];
			return {
				homeTeamId: host[0]?.teamCbaId !== undefined && host[0]?.teamCbaId !== null ? String(host[0].teamCbaId) : null,
				awayTeamId: guest[0]?.teamCbaId !== undefined && guest[0]?.teamCbaId !== null ? String(guest[0].teamCbaId) : null
			};
		} catch (error) {
			console.warn(`⚠️ [CbaScraper] Roster lookup failed for ${scheduleKey}: ${error.message}`);
			return { homeTeamId: null, awayTeamId: null };
		}
	}

	/**
	 * @description Resolves the normalized play-by-play payload for a game ID.
	 * Order: mock (test mode) -> `schedule-eventses/filterPage` (whole game via
	 * `quarterNum: null`) -> `schedule-other-data` (roster with `gameStart` starters) ->
	 * team IDs from the harvest index (roster fallback). Fixtures without recorded
	 * play-by-play (pre-2017 seasons) normalize to an empty `events` array so the extract
	 * stage logs its "0 PBP actions" skip instead of failing schema validation.
	 * @param {string} gameId - Unified game identifier (e.g. `CBA2024_100110655`)
	 * @param {string|number} [year] - Season start year, kept for extractor API parity
	 * @returns {Promise<Object>} Payload containing `events` and `players`
	 * @throws {Error} When no schedule key can be derived or the events feed transport fails
	 */
	async fetchPbp(gameId, year = null) {
		const { scheduleKey } = this.parseGameId(gameId);
		const scheduleMeta = this.gameIndex instanceof Map ? this.gameIndex.get(scheduleKey) : null;
		const apiClient = this.getGameApiClient(scheduleKey);

		// Test mode bypasses the network entirely.
		if (this.bypassNetwork) {
			return this.getMockPbpPayload(gameId);
		}

		if (!scheduleKey) {
			throw new Error(`Unable to derive a CBA schedule key from game ID ${gameId}.`);
		}

		// 1. Team IDs so every event's `team_id` joins the box score tables, and so the
		//    rich feed's rows can be assigned a side before the events are normalized.
		const { homeTeamId, awayTeamId } = await this.fetchTeamIds(scheduleKey);

		// 2. Event rows: one request returns the entire game. The unfiltered `/list`
		//    payload is preferred: it keeps the same events plus `sequenceNum` and the
		//    period-boundary rows, so the deleted break substitution is detectable and its
		//    `playerCNName1..3`/missing `type` are normalized to the `filterPage` shape.
		//    `filterPage` remains the fallback when the richer feed is unavailable.
		let events = [];
		let sequenceSource = 'filterPage';
		try {
			const listed = await apiClient.request('/schedule-eventses/list', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ scheduleId: scheduleKey })
			}, 2, 1000);
			if (Array.isArray(listed) && listed.length > 0) {
				events = [...listed]
					.sort((a, b) => Number(a.sequenceNum) - Number(b.sequenceNum))
					.map((row) => normalizeCbaListRow(row, { homeTeamId, awayTeamId }));
				sequenceSource = 'list';
			}
		} catch (error) {
			console.warn(`⚠️ [CbaScraper] /schedule-eventses/list failed for ${gameId}: ${error.message}. Falling back to filterPage.`);
		}
		if (events.length === 0) {
			let eventPage;
			try {
				eventPage = await apiClient.request('/schedule-eventses/filterPage?startNum=0', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ scheduleId: scheduleKey, quarterNum: null })
				}, 2, 1000);
			} catch (error) {
				throw new Error(`No CBA play-by-play events resolved for ${gameId}: ${error.message}`);
			}
			events = (eventPage && typeof eventPage === 'object' && Array.isArray(eventPage.records))
				? eventPage.records : [];
		}

		// The provider deletes one row at every period break; the gap in `sequenceNum`
		// is the evidence, and the deletion is reported rather than papered over.
		const deletedBreakRows = detectCbaDeletedBreakRows(events);
		if (deletedBreakRows.length > 0) {
			console.warn(`⚠️ [CbaScraper] ${gameId}: the official feed deleted ${deletedBreakRows.length} period-break substitution row(s) (periods ${deletedBreakRows.map(row => row.period).join(', ')}).`);
		}

		// 2. Roster with starter flags: `/schedule-eventses/list` carries actor IDs too, so
		//    use its alias-to-player-ID map first. `schedule-other-data` is only the fallback
		//    for payloads without actor IDs, because it now returns HTTP 500 on some games.
		//    The transformer still seeds lineups from box-score starters, never `gameStart`.
		/** @type {Array<{playerId: string, cnAlias: string, gameStart: number, side: 'home'|'away'}>} */
		let players = cbaPlayersFromListRows(events, homeTeamId, awayTeamId);
		if (players.length === 0) {
			try {
				const other = await apiClient.request('/player-match-datas/schedule-other-data', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ scheduleId: scheduleKey })
				}, 2, 1000);
				for (const [side, list] of [['home', other?.homePlayers], ['away', other?.visitingPlayers]]) {
					for (const p of Array.isArray(list) ? list : []) {
						if (!p || p.cnAlias === null || p.cnAlias === undefined || p.playerId === null || p.playerId === undefined) continue;
						players.push({
							playerId: String(p.playerId),
							cnAlias: String(p.cnAlias),
							gameStart: Number(p.gameStart) || 0,
							side: /** @type {'home'|'away'} */ (side)
						});
					}
				}
			} catch (error) {
				console.warn(`⚠️ [CbaScraper] schedule-other-data failed for ${scheduleKey}: ${error.message}. Player IDs will not resolve.`);
			}
		}

		if (events.length === 0) {
			console.warn(`⚠️ [CbaScraper] Play-by-play feed for ${gameId} returned 0 rows. Returning empty play-by-play.`);
		}

		return {
			scheduleId: scheduleKey,
			homeTeamId,
			awayTeamId,
			competitionId: scheduleMeta?.competitionId || 'cba',
			eventName: scheduleMeta?.eventName || null,
			isSpecialEvent: Boolean(scheduleMeta?.isSpecialEvent),
			sequenceSource,
			deletedBreakRows,
			players,
			events
		};
	}

	/**
	 * @description Returns a schema-compliant unplayed skeleton box score.
	 * @param {string} gameId - Unified game identifier
	 * @param {string} yearPrefix - Season start year
	 * @param {Object|null} [meta] - Optional game metadata to retain team names/scores
	 * @returns {Object} Unified box score skeleton with empty player arrays
	 */
	getUnplayedSkeleton(gameId, yearPrefix, meta = null) {
		return createUnplayedSkeleton(gameId, yearPrefix, meta);
	}

	/**
	 * @description Generates mock unified box scores used by the test suite.
	 * Player points sum exactly to the official team scores (no points variance).
	 * @param {string} gameId - Unified game identifier
	 * @returns {Object} Mock unified box score
	 */
	getMockUnifiedBoxScore(gameId) {
		const { yearPrefix, scheduleKey } = this.parseGameId(gameId);
		const secondGame = scheduleKey === '20002';

		return {
			gameId,
			season: yearPrefix,
			gameDate: `${yearPrefix}-12-01`,
			homeTeam: secondGame
				? {
					teamId: '29140',
					teamName: '浙江稠州金租',
					score: 78,
					players: [
						mockPlayer({ playerId: '90006', playerName: '吴前', min: '36:15', pts: 44, fgm: 14, fga: 25, fg3m: 7, fg3a: 15, ftm: 9, fta: 10, oreb: 1, dreb: 5, ast: 7, stl: 2, blk: 0, tov: 4, pf: 3, plusMinus: 6 }),
						mockPlayer({ playerId: '90007', playerName: '程帅澎', min: '30:05', pts: 34, fgm: 11, fga: 18, fg3m: 4, fg3a: 9, ftm: 8, fta: 9, oreb: 0, dreb: 4, ast: 5, stl: 2, blk: 0, tov: 2, pf: 4, plusMinus: 4 })
					]
				}
				: {
					teamId: '29124',
					teamName: '广东东阳光',
					score: 86,
					players: [
						mockPlayer({ playerId: '90001', playerName: '胡明轩', min: '31:05', pts: 30, fgm: 11, fga: 19, fg3m: 4, fg3a: 9, ftm: 4, fta: 5, oreb: 1, dreb: 4, ast: 6, stl: 2, blk: 0, tov: 3, pf: 2, plusMinus: 12 }),
						mockPlayer({ playerId: '90002', playerName: '马尚·布鲁克斯', min: '28:40', pts: 28, fgm: 10, fga: 17, fg3m: 3, fg3a: 7, ftm: 5, fta: 6, oreb: 0, dreb: 5, ast: 4, stl: 1, blk: 0, tov: 2, pf: 3, plusMinus: 9 }),
						mockPlayer({ playerId: '90003', playerName: '徐杰', min: '33:10', pts: 28, fgm: 9, fga: 15, fg3m: 4, fg3a: 8, ftm: 6, fta: 6, oreb: 0, dreb: 2, ast: 8, stl: 2, blk: 0, tov: 1, pf: 1, plusMinus: 11 })
					]
				},
			awayTeam: secondGame
				? {
					teamId: '29117',
					teamName: '新疆伊力特',
					score: 85,
					players: [
						mockPlayer({ playerId: '90008', playerName: '阿不都沙拉木', min: '34:50', pts: 45, fgm: 15, fga: 24, fg3m: 3, fg3a: 7, ftm: 12, fta: 13, oreb: 3, dreb: 7, ast: 4, stl: 2, blk: 1, tov: 3, pf: 3, plusMinus: 5 }),
						mockPlayer({ playerId: '90009', playerName: '齐麟', min: '31:30', pts: 40, fgm: 13, fga: 21, fg3m: 6, fg3a: 12, ftm: 8, fta: 9, oreb: 1, dreb: 4, ast: 3, stl: 1, blk: 0, tov: 2, pf: 2, plusMinus: 3 })
					]
				}
				: {
					teamId: '29129',
					teamName: '辽宁本钢',
					score: 69,
					players: [
						mockPlayer({ playerId: '90004', playerName: '赵继伟', min: '35:20', pts: 36, fgm: 12, fga: 21, fg3m: 6, fg3a: 12, ftm: 6, fta: 6, oreb: 1, dreb: 3, ast: 9, stl: 3, blk: 0, tov: 2, pf: 3, plusMinus: -8 }),
						mockPlayer({ playerId: '90005', playerName: '张镇麟', min: '32:45', pts: 33, fgm: 12, fga: 20, fg3m: 5, fg3a: 10, ftm: 4, fta: 5, oreb: 2, dreb: 6, ast: 3, stl: 1, blk: 2, tov: 3, pf: 4, plusMinus: -9 })
					]
				}
		};
	}

	/**
	 * @description Generates mock play-by-play payloads used by the test suite. The mock
	 * mirrors the official feed's semantics: `minutes`/`seconds` clocks, running scores that
	 * can dip on a correction and restore on the next basket, `type` as the primary actor's
	 * side, Chinese `textualFormat` rows without player IDs, and no starting-lineup
	 * substitution rows (starters arrive through `gameStart`). The grammar exercised across
	 * the 31 rows covers the opening tip, made shots with both assist forms, misses with
	 * player/team/offensive rebounds, a blocked shot, turnover + steal, boundary and pass
	 * turnovers, two-shot and single free throws, a technical-foul penalty shot, a
	 * substitution run, a timeout, a period boundary and the score correction. The two mock
	 * games reuse the schedule keys of the mock box scores (`20001`, `20002`) and their team
	 * IDs match those box scores; segment points reconstruct the final feed scores exactly
	 * (16-21 and 3-8).
	 * @param {string} gameId - Unified game identifier
	 * @returns {Object} Mock payload containing `events` and `players`
	 */
	getMockPbpPayload(gameId) {
		const { scheduleKey } = this.parseGameId(gameId);
		const secondGame = scheduleKey === '20002';

		/**
		 * @description Builds one official-style feed row with the feed's defaults applied.
		 * @param {number} minutes - Whole minutes remaining in the period
		 * @param {number} seconds - Remaining seconds in the period
		 * @param {number} quarterNum - Period number
		 * @param {number} homeScore - Post-action home score
		 * @param {number} visitorScore - Post-action away score
		 * @param {number} type - Side of `playerCNNames[0]` (1=home, 2=away)
		 * @param {string[]} playerCNNames - Row's primary/secondary actor names
		 * @param {string} textualFormat - Chinese play description
		 * @returns {Record<string, any>} Raw feed row
		 */
		const mkRow = (minutes, seconds, quarterNum, homeScore, visitorScore, type, playerCNNames, textualFormat) => ({
			minutes,
			seconds,
			homeColor: '#C8102E',
			visitingColor: '#002F6C',
			color: type === 1 ? '#C8102E' : '#002F6C',
			visitorScore,
			homeScore,
			quarterNum,
			textualFormat,
			type,
			btTextualFormat: textualFormat,
			teamCNAlias1: null,
			teamCNAlias2: null,
			teamCNAlias3: null,
			playerCNNames,
			playerScore: null,
			playerFouls: null,
			distance: null
		});

		/**
		 * @description Builds one roster entry as returned by `schedule-other-data`.
		 * @param {string} playerId - Mock player ID
		 * @param {string} cnAlias - Chinese player name
		 * @param {number} gameStart - Starter flag (1=starters, 0=bench)
		 * @param {'home'|'away'} side - Scoreboard side
		 * @returns {Record<string, any>} Roster entry
		 */
		const mkPlayer = (playerId, cnAlias, gameStart, side) => ({ playerId, cnAlias, gameStart, side });

		if (secondGame) {
			return {
				scheduleId: scheduleKey,
				homeTeamId: '29140',
				awayTeamId: '29117',
				players: [
					mkPlayer('90006', '吴前', 1, 'home'),
					mkPlayer('90007', '程帅澎', 1, 'home'),
					mkPlayer('90101', '余嘉豪', 1, 'home'),
					mkPlayer('90102', '王奕博', 1, 'home'),
					mkPlayer('90103', '陆文博', 1, 'home'),
					mkPlayer('90107', '张大宇', 0, 'home'),
					mkPlayer('90008', '阿不都沙拉木', 1, 'away'),
					mkPlayer('90009', '齐麟', 1, 'away'),
					mkPlayer('90104', '赵睿', 1, 'away'),
					mkPlayer('90105', '伊力福拉提', 1, 'away'),
					mkPlayer('90106', '西尔扎提', 1, 'away')
				],
				events: [
					mkRow(10, 0, 1, 0, 0, 1, ['吴前', '西尔扎提'], '吴前和西尔扎提跳球，浙江稠州金租队得到球权'),
					mkRow(9, 30, 1, 0, 3, 2, ['阿不都沙拉木', '赵睿'], '阿不都沙拉木接到赵睿的助攻，三分跳投得分'),
					mkRow(9, 0, 1, 2, 3, 1, ['吴前'], '吴前跳投，命中得分'),
					mkRow(8, 30, 1, 2, 3, 2, ['齐麟', '程帅澎'], '齐麟失误，被程帅澎断下'),
					mkRow(8, 0, 1, 2, 5, 2, ['赵睿'], '赵睿带球上篮得分'),
					mkRow(7, 0, 1, 3, 5, 1, ['程帅澎'], '程帅澎一罚命中'),
					mkRow(6, 0, 1, 3, 5, 1, ['张大宇'], '浙江稠州金租队换人，张大宇换下了余嘉豪'),
					mkRow(5, 0, 1, 3, 8, 2, ['齐麟'], '齐麟三分投篮得分')
				]
			};
		}

		return {
			scheduleId: scheduleKey,
			homeTeamId: '29124',
			awayTeamId: '29129',
			players: [
				mkPlayer('90001', '胡明轩', 1, 'home'),
				mkPlayer('90002', '马尚·布鲁克斯', 1, 'home'),
				mkPlayer('90003', '徐杰', 1, 'home'),
				mkPlayer('90010', '杜润旺', 1, 'home'),
				mkPlayer('90011', '张昊', 1, 'home'),
				mkPlayer('90015', '黄荣奇', 0, 'home'),
				mkPlayer('90016', '徐昕', 0, 'home'),
				mkPlayer('90004', '赵继伟', 1, 'away'),
				mkPlayer('90005', '张镇麟', 1, 'away'),
				mkPlayer('90012', '弗格', 1, 'away'),
				mkPlayer('90013', '付豪', 1, 'away'),
				mkPlayer('90014', '韩德君', 1, 'away'),
				mkPlayer('90017', '赵率舟', 0, 'away')
			],
			events: [
				mkRow(10, 0, 1, 0, 0, 1, ['胡明轩', '韩德君'], '胡明轩和韩德君跳球，广东东阳光队得到球权'),
				mkRow(9, 52, 1, 2, 0, 1, ['胡明轩'], '胡明轩带球上篮得分'),
				mkRow(9, 45, 1, 2, 3, 2, ['张镇麟', '赵继伟'], '张镇麟助攻赵继伟三分投篮得分'),
				mkRow(9, 30, 1, 2, 3, 1, ['马尚·布鲁克斯', '付豪'], '马尚·布鲁克斯跳投不中，付豪获得防守篮板'),
				mkRow(9, 12, 1, 4, 3, 1, ['徐杰', '胡明轩'], '徐杰接到胡明轩的助攻，带球上篮得分'),
				mkRow(8, 55, 1, 4, 3, 2, ['赵继伟', '胡明轩'], '赵继伟失误，被胡明轩断下'),
				mkRow(8, 40, 1, 4, 3, 1, ['马尚·布鲁克斯'], '马尚·布鲁克斯三分跳投不中，辽宁本钢队获得防守篮板'),
				mkRow(8, 22, 1, 4, 5, 2, ['张镇麟'], '张镇麟灌篮得分'),
				mkRow(8, 1, 1, 4, 5, 1, ['黄荣奇'], '广东东阳光队换人，黄荣奇换下了胡明轩'),
				mkRow(7, 58, 1, 4, 5, 1, ['徐昕'], '广东东阳光队换人，徐昕换下了张昊'),
				mkRow(7, 30, 1, 4, 7, 2, ['弗格'], '弗格带球上篮得分'),
				mkRow(6, 45, 1, 4, 7, 2, [], '辽宁本钢队常规暂停'),
				mkRow(5, 30, 1, 5, 7, 1, ['徐杰'], '徐杰两罚，第一罚命中'),
				mkRow(5, 27, 1, 6, 7, 1, ['徐杰'], '徐杰两罚，第二罚命中'),
				mkRow(4, 10, 1, 6, 9, 2, ['赵继伟'], '赵继伟跳投，命中得分'),
				mkRow(3, 5, 1, 8, 9, 1, ['徐杰', '杜润旺'], '徐杰助攻杜润旺灌篮得分'),
				mkRow(2, 12, 1, 8, 9, 2, ['付豪', '徐昕'], '付豪进攻犯规 (徐昕造成了犯规)'),
				mkRow(1, 0, 1, 8, 9, 1, ['黄荣奇'], '黄荣奇传球失误'),
				mkRow(0, 19, 1, 8, 11, 2, ['张镇麟'], '张镇麟跳投，命中得分'),
				mkRow(10, 0, 2, 10, 11, 1, ['马尚·布鲁克斯'], '马尚·布鲁克斯跳投，命中得分'),
				mkRow(9, 40, 2, 9, 11, 2, ['赵率舟'], '辽宁本钢队换人，赵率舟换下了弗格'),
				mkRow(9, 15, 2, 9, 13, 2, ['赵率舟'], '赵率舟上篮得分'),
				mkRow(8, 50, 2, 9, 13, 1, ['马尚·布鲁克斯', '杜润旺'], '马尚·布鲁克斯三分跳投不中，杜润旺抢到进攻篮板'),
				mkRow(8, 30, 2, 12, 13, 1, ['杜润旺'], '杜润旺补篮得分'),
				mkRow(7, 0, 2, 12, 13, 2, ['赵继伟'], '赵继伟失误，踩线'),
				mkRow(6, 20, 2, 12, 16, 2, ['张镇麟'], '张镇麟三分投篮得分'),
				mkRow(5, 0, 2, 12, 16, 1, ['胡明轩'], '广东东阳光队换人，胡明轩换下了黄荣奇'),
				mkRow(4, 30, 2, 12, 18, 2, ['韩德君'], '韩德君灌篮得分'),
				mkRow(3, 10, 2, 13, 18, 1, ['胡明轩'], '技术犯规罚球，胡明轩罚球命中'),
				mkRow(2, 0, 2, 16, 18, 1, ['胡明轩'], '胡明轩三分跳投，命中得分'),
				mkRow(0, 19, 2, 16, 21, 2, ['赵率舟'], '赵率舟三分投篮得分')
			]
		};
	}
}

export default CbaScraper;
