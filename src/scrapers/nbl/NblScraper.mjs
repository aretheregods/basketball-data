import fs from 'fs/promises';
import path from 'path';
import { HTTPClient } from '#utils';
import { NblHarvester } from './harvesters/NblHarvester.mjs';
import { NblPbpHarvester } from './harvesters/NblPbpHarvester.mjs';
import { parseNblHtml } from './parsers/NblParser.mjs';
import { extractEntityId, resolveUnattributedMakes } from './pbp/NblPbpTransformer.mjs';

/**
 * @description Collects every scalar identifier (external and internal) used to identify a
 * player so participants can be deduplicated across `player_match_statistics` and
 * `calculated_player_statistics`, which populate different ID fields.
 * @param {Object} [player] - Feed player object.
 * @returns {string[]} Unique non-empty identifiers.
 */
function participantIds(player) {
	if (!player || typeof player !== 'object') return [];
	return [...new Set(
		[player.external_id, player.id]
			.filter(value => value !== undefined && value !== null && String(value) !== '')
			.map(String)
	)];
}

/**
 * @description Converts a decimal-minutes value (e.g. 15.5) into the "MM:SS" clock string used
 * by boxscore `statistics.min`. Values already formatted as "MM:SS" pass through unchanged.
 * @param {any} value - Decimal minutes or a clock string.
 * @returns {string} Minutes formatted as "MM:SS".
 */
function toClockMinutes(value) {
	if (typeof value === 'string' && value.includes(':')) return value;
	const totalSeconds = Math.round((Number(value) || 0) * 60);
	return `${String(Math.floor(totalSeconds / 60)).padStart(2, '0')}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

/**
 * @description Merges game-total rows from `calculated_player_statistics` (period "0") into the
 * primary `player_match_statistics` row list for any participant the primary list omits.
 * Rosetta has been observed dropping players entirely from `player_match_statistics` while the
 * calculated totals still carry their complete stat line, leaving player sums short of the
 * official team score. Rows without evidence of participation (zero minutes, points, and
 * attempts) are treated as DNP roster entries and skipped.
 * @param {Object[]} rows - Stat rows (mutated in place).
 * @param {Object} match - Rosetta match payload.
 * @returns {Object[]} The same row list, including backfilled participants.
 */
function appendCalculatedParticipants(rows, match) {
	const calculated = match?.calculated_player_statistics;
	if (!Array.isArray(calculated) || calculated.length === 0) return rows;
	const seen = new Set();
	for (const row of rows) {
		for (const id of participantIds(row.player)) seen.add(id);
	}
	for (const row of calculated) {
		if (String(row?.period ?? '0') !== '0') continue;
		const ids = participantIds(row.player);
		if (ids.length === 0 || ids.some(id => seen.has(id))) continue;
		const participated = (Number(row.minutes) || 0) > 0
			|| (Number(row.points) || 0) > 0
			|| (Number(row.field_goals_attempted) || 0) > 0;
		if (!participated) continue;
		ids.forEach(id => seen.add(id));
		rows.push({ ...row, minutes: toClockMinutes(row.minutes) });
	}
	return rows;
}

/**
 * @description Credits successful scoring actions that the feed recorded without a player onto
 * the matching boxscore player so player totals reconcile with the official team score. Only
 * applied while a team's player-point sum trails its score, so games that already reconcile
 * are never modified. Scorers are resolved through the and-one free throw that follows a make.
 * @param {Object} boxScore - Normalized boxscore (mutated in place).
 * @param {Object} match - Rosetta match payload containing `play_by_play`.
 * @returns {Object} The same boxscore instance.
 */
function reconcileBoxScoreWithPbp(boxScore, match) {
	const playByPlay = match?.play_by_play;
	if (!Array.isArray(playByPlay) || playByPlay.length === 0) return boxScore;
	const unattributedMakes = resolveUnattributedMakes(playByPlay);
	if (unattributedMakes.size === 0) return boxScore;

	for (const side of [boxScore.homeTeam, boxScore.awayTeam]) {
		const playerSum = () => side.players.reduce((total, player) => total + (Number(player.statistics.pts) || 0), 0);
		const score = Number(side.score) || 0;
		let gap = score - playerSum();
		if (gap <= 0) continue;
		let credited = 0;
		for (const action of playByPlay) {
			if (gap <= 0) break;
			const scorer = unattributedMakes.get(String(action.action_id));
			if (!scorer) continue;
			const scorerIds = participantIds(scorer);
			const player = side.players.find(entry => scorerIds.includes(String(entry.playerId)));
			if (!player) continue;
			const actionTeamId = extractEntityId(action.team);
			if (actionTeamId && side.teamId && actionTeamId !== side.teamId) continue;
			const points = action.action_type === '3pt' ? 3 : action.action_type === '2pt' ? 2 : 1;
			if (points > gap) continue;
			const stats = player.statistics;
			stats.pts += points;
			if (action.action_type === 'freeThrow') {
				stats.ftm += 1;
				stats.fta += 1;
			} else {
				stats.fgm += 1;
				stats.fga += 1;
				if (action.action_type === '3pt') {
					stats.fg3m += 1;
					stats.fg3a += 1;
				}
			}
			gap -= points;
			credited += 1;
		}
		if (credited > 0) {
			console.log(`🔧 [NblScraper] Credited ${credited} unattributed and-one make(s) to ${side.teamName} in ${boxScore.gameId}.`);
		}
		const finalSum = playerSum();
		if (finalSum !== score) {
			console.warn(`⚠️ [NblScraper] Boxscore mismatch remains for ${side.teamName} in ${boxScore.gameId}: team score ${score} vs player sum ${finalSum}.`);
		}
	}
	return boxScore;
}

/**
 * @class NblScraper
 * @description Scraper for Oceania NBL competition.
 * Fetches, caches, parses, and normalizes NBL game box score statistics from Proballers and FIBA LiveStats.
 */
export class NblScraper extends HTTPClient {
	/**
	 * @constructor
	 * @param {Object} [options={}] - Scraper options
	 */
	constructor(options = {}) {
		super('https://www.proballers.com');
		this.harvester = new NblHarvester(this);
		this.pbpHarvester = new NblPbpHarvester(options);
		this.gameSlugs = [];
		this.gameUrlMap = new Map();
		this.bypassNetwork = process.env.NODE_ENV === 'test';
	}

	/**
	 * @description Fetches NBL play-by-play data using NblPbpHarvester
	 * @param {string} gameId
	 * @param {string|number} year
	 * @returns {Promise<Object>}
	 */
	async fetchPbp(gameId, year) {
		return this.pbpHarvester.fetchNblPbp(gameId, year);
	}

	/**
	 * @description Associates a game ID with its full Proballers URL during schedule harvesting.
	 * @param {string} gameId
	 * @param {string} url
	 */
	setGameUrl(gameId, url) {
		this.gameUrlMap.set(gameId, url);
	}

	/**
	 * @description Fetches all game slugs/IDs for NBL for a given season.
	 * @param {string|number} year - The season year
	 * @returns {Promise<string[]>} List of game slugs
	 */
	async getSeasonGameSlugs(year) {
		const slugs = await this.harvester.getSeasonGameSlugs(year);
		this.gameSlugs = slugs;
		this.pbpHarvester.unplayedGameIds = this.unplayedGameIds || new Set();
		return slugs;
	}

	/**
	 * @description Parses the competition, season, and gamecode from an NBL gameId.
	 * NBL game ID is formatted as matchup-O{season}_{gameCode}, e.g. melbourne-united-vs-sydney-kings-O2025_10001.
	 * @param {string} gameId
	 * @returns {{ competitionId: string, seasonCode: string, gameCode: string, yearPrefix: string }}
	 */
	parseGameId(gameId) {
		const clean = String(gameId || '').trim();
		const parts = clean.split('_');
		const gameCode = parts[1] || '1';
		const keyPart = parts[0] || 'O2025';

		// Extract season code segment from keyPart, e.g. "O2025" -> "2025" or "matchup-O2025" -> "2025"
		const segmentMatch = keyPart.match(/(?:-)?O(\d{4})$/i);
		const seasonCode = segmentMatch ? segmentMatch[1] : '2025';
		const yearPrefix = seasonCode;

		return {
			competitionId: 'nbl',
			seasonCode,
			gameCode,
			yearPrefix
		};
	}

	/**
	 * @description Returns the complete Game page URL for the given game ID.
	 * @param {string} gameId
	 * @returns {string} Game page URL
	 */
	getGameEndpoint(gameId) {
		const { gameCode, seasonCode } = this.parseGameId(gameId);
		const key = `O${seasonCode}_${gameCode}`;
		return this.gameUrlMap.get(key) || this.gameUrlMap.get(gameId) || this.gameUrlMap.get(gameCode) || `https://www.proballers.com/basketball/game/${gameCode}/matchup`;
	}

	/**
	 * @description Returns the game ID itself.
	 * @param {string} gameId
	 * @returns {string}
	 */
	getGameUrl(gameId) {
		return gameId;
	}

	/**
	 * @description Formats unified box score by loading NBL match pages with Playwright or using cached files.
	 * @param {string} url - Game ID
	 * @param {Object} [options]
	 * @param {number} [retries]
	 * @param {number} [delay]
	 * @returns {Promise<Object>} Cleaned and structured box score object
	 */
	async request(url, options = {}, retries = 3, delay = 1000) {
		const gameId = url;
		const { yearPrefix, gameCode } = this.parseGameId(gameId);

		// If in test mode, bypass real network calls and return mock data
		if (this.bypassNetwork) {
			return this.getMockUnifiedBoxScore(gameId);
		}

		// Interleague preseason exhibitions (NBL club vs non-NBL opponent) are irrelevant to
		// NBL analysis: short-circuit to the unplayed skeleton so no feed/page is requested
		// and the extract stage skips cache-file creation.
		try {
			if (await this.pbpHarvester.isInterleaguePreseasonGame(gameId, yearPrefix)) {
				console.log(`⏭️ [NblScraper] Game ${gameId} is an interleague preseason exhibition. Skipping boxscore load.`);
				return this.getUnplayedSkeleton(gameId, yearPrefix);
			}
		} catch (error) {
			console.warn(`⚠️ [NblScraper] Interleague preseason check failed for ${gameId} (failing open): ${error.message}`);
		}

		// Rosetta is the authoritative NBL boxscore source. The NBL match page is not
		// Proballers HTML and does not contain the tables expected by NblParser.
		try {
			const match = await this.pbpHarvester.fetchRosettaMatchData(gameId, yearPrefix);
			const rosettaBoxScore = this.normalizeRosettaBoxScore(gameId, yearPrefix, match);
			if (rosettaBoxScore) return rosettaBoxScore;
		} catch (error) {
			console.warn(`⚠️ [NblScraper] Rosetta boxscore lookup failed for ${gameId}: ${error.message}`);
		}

		// Parse matchup team names from the gameId slug for mapping
		const slugParts = gameId.split('-O')[0].split('-vs-');
		const homeSlugExpected = slugParts[0] || '';
		const awaySlugExpected = slugParts[1] || '';

		// Set up directories for side-cache HTML saving
		const htmlCacheDir = path.resolve('data/raw/nbl', String(yearPrefix));
		await fs.mkdir(htmlCacheDir, { recursive: true });
		const htmlCachePath = path.join(htmlCacheDir, `${gameCode}.html`);

		let htmlContent = '';
		try {
			// Check if we already have the raw HTML cached locally
			const stats = await fs.stat(htmlCachePath);
			if (stats.size > 0) {
				console.log(`⏭️ [NblScraper] HTML cache found for game ${gameCode}. Reading from disk...`);
				htmlContent = await fs.readFile(htmlCachePath, 'utf8');
			}
		} catch (e) {
			// Cache miss, proceed to fetch
		}

		if (!htmlContent) {
			const matchUrl = this.getGameEndpoint(gameId);
			console.log(`📡 [NblScraper] Loading NBL Boxscore from ${matchUrl}...`);

			// Inject 500ms delay to prevent rate limiting
			console.log(`⏳ [NblScraper] Rate limit protection: sleeping 500ms...`);
			await new Promise(resolve => setTimeout(resolve, 500));

			const { chromium } = await import('playwright');
			const browser = await chromium.launch({
				headless: true,
				args: [
					'--disable-blink-features=AutomationControlled',
					'--disable-features=IsolateOrigins,site-per-process',
					'--no-sandbox',
					'--disable-setuid-sandbox'
				]
			});

			const context = await browser.newContext({
				userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
				viewport: { width: 1920, height: 1080 },
				locale: 'en-US'
			});

			await context.addInitScript(() => {
				Object.defineProperty(navigator, 'webdriver', { get: () => false });
				Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
				Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
			});

			const page = await context.newPage();

			try {
				await page.goto(matchUrl, { waitUntil: 'domcontentloaded' });
				// Allow time for Cloudflare challenge / table data to render
				for (let i = 0; i < 15; i++) {
					await page.waitForTimeout(1000);
					const count = await page.evaluate(() => document.querySelectorAll('table').length);
					if (count > 0) break;
				}
				htmlContent = await page.content();
				await fs.writeFile(htmlCachePath, htmlContent, 'utf8');
				console.log(`💾 [NblScraper] Saved raw NBL Boxscore HTML to ${htmlCachePath}`);
			} catch (error) {
				console.error(`❌ [NblScraper] Error fetching game ${gameId}:`, error.message || error);
				await browser.close();
				return this.getUnplayedSkeleton(gameId, yearPrefix);
			} finally {
				await browser.close();
			}
		}

		try {
			return parseNblHtml(htmlContent, homeSlugExpected, awaySlugExpected, gameId, yearPrefix);
		} catch (error) {
			console.error(`❌ [NblScraper] Error parsing game HTML ${gameId}:`, error.message || error);
			return this.getUnplayedSkeleton(gameId, yearPrefix);
		}
	}

	/**
	 * @description Converts a Rosetta match record into the normalized NBL boxscore schema.
	 * @param {string} gameId - NBL schedule game ID.
	 * @param {string} season - Four-digit season year.
	 * @param {Object|null} match - Rosetta match record.
	 * @returns {Object|null} Normalized boxscore, or null when player statistics are absent.
	 */
	normalizeRosettaBoxScore(gameId, season, match) {
		const stats = match?.player_match_statistics;
		if (!Array.isArray(stats) || stats.length === 0) return null;
		const home = match.home_team || {};
		const away = match.away_team || {};
		const rows = stats.filter(row => String(row.period ?? '0') === '0' && row.participated !== false);
		// The primary stat list occasionally omits participants entirely; merge their game
		// totals from `calculated_player_statistics` so player sums can reach the team score.
		appendCalculatedParticipants(rows, match);
		const normalizePlayer = row => {
			const player = row.player || {};
			const value = (field, fallback) => Number(row[field] ?? fallback ?? 0) || 0;
			return {
				playerId: String(player.external_id || player.id || row.external_id || ''),
				playerName: String(player.full_name || [player.first_name, player.last_name].filter(Boolean).join(' ') || 'Unknown'),
				statistics: {
					min: String(row.minutes || row.minutes_string || '00:00'),
					pts: value('points'), fgm: value('field_goals_made'), fga: value('field_goals_attempted'),
					fg3m: value('three_points_made'), fg3a: value('three_points_attempted'),
					ftm: value('free_throws_made'), fta: value('free_throws_attempted'),
					oreb: value('offensive_rebounds'), dreb: value('defensive_rebounds'), reb: value('rebounds'),
					ast: value('assists'), stl: value('steals'), blk: value('blocks'),
					tov: value('turnovers'), pf: value('personal_fouls', row.fouls), plus_minus: value('plus_minus')
				}
			};
		};
		// Match teams on `external_id` first: calculated stat rows carry the internal team ID in
		// `id` while `external_id` is the key shared with `home_team`/`away_team`.
		const teamKey = record => String(record?.external_id || record?.id || '');
		const team = (teamRecord, score, teamRows) => ({
			teamId: String(teamRecord.id || teamRecord.team_code || ''),
			teamName: String(teamRecord.name || teamRecord.external_team_name || 'Unknown'),
			score: Number(score) || 0,
			players: teamRows.filter(row => teamKey(row.team) === teamKey(teamRecord))
				.map(normalizePlayer)
		});
		const homePlayers = rows.filter(row => teamKey(row.team) === teamKey(home));
		const awayPlayers = rows.filter(row => teamKey(row.team) === teamKey(away));
		if (homePlayers.length === 0 || awayPlayers.length === 0) return null;
		const boxScore = {
			gameId,
			season: String(season),
			gameDate: String(match.start_time_datetime || match.start_time || '').slice(0, 10),
			homeTeam: team(home, match.home_score, homePlayers),
			awayTeam: team(away, match.away_score, awayPlayers)
		};
		// Some feeds increment the team score for a basket they never attribute to a player;
		// credit those makes (resolved via the and-one free throw) so the sums reconcile.
		return reconcileBoxScoreWithPbp(boxScore, match);
	}

	/**
	 * @description Returns standard unplayed skeleton boxscore.
	 * @param {string} gameId
	 * @param {string} yearPrefix
	 * @returns {Object}
	 */
	getUnplayedSkeleton(gameId, yearPrefix) {
		return {
			gameId,
			season: yearPrefix,
			gameDate: '',
			homeTeam: {
				teamId: '',
				teamName: 'Unplayed',
				score: 0,
				players: []
			},
			awayTeam: {
				teamId: '',
				teamName: 'Unplayed',
				score: 0,
				players: []
			}
		};
	}

	/**
	 * @description Generates mock data for fallback / testing.
	 * @param {string} gameId
	 * @returns {Object}
	 */
	getMockUnifiedBoxScore(gameId) {
		const { yearPrefix } = this.parseGameId(gameId);
		return {
			gameId,
			season: yearPrefix,
			gameDate: `${yearPrefix}-11-15`,
			homeTeam: {
				teamId: "MELB",
				teamName: "MELBOURNE UNITED",
				score: 98,
				players: [
					{
						playerId: "chris-goulding",
						playerName: "Chris Goulding",
						statistics: {
							min: "28:15", pts: 21, fgm: 7, fga: 14, fg3m: 5, fg3a: 10, ftm: 2, fta: 2,
							oreb: 0, dreb: 3, reb: 3, ast: 4, stl: 1, blk: 0, tov: 2, pf: 2, plus_minus: 6
						}
					}
				]
			},
			awayTeam: {
				teamId: "SYDN",
				teamName: "SYDNEY KINGS",
				score: 92,
				players: [
					{
						playerId: "jaylen-adams",
						playerName: "Jaylen Adams",
						statistics: {
							min: "32:10", pts: 25, fgm: 9, fga: 18, fg3m: 3, fg3a: 7, ftm: 4, fta: 5,
							oreb: 1, dreb: 4, reb: 5, ast: 7, stl: 2, blk: 1, tov: 3, pf: 3, plus_minus: -6
						}
					}
				]
			}
		};
	}
}

export default NblScraper;
