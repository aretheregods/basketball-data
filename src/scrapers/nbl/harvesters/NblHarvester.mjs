import { HTTPClient } from '#utils';
import fs from 'fs/promises';
import path from 'path';
import { buildNblTeamIdSet, isInterleaguePreseasonMatch } from './nblScheduleUtils.mjs';

/**
 * @description Harvester for Oceania NBL schedules from official Rosetta API, NBL Schedule page navigation, & Proballers.
 * Discovers and collects match IDs across NBL seasons.
 */
export class NblHarvester extends HTTPClient {
	/**
	 * @constructor
	 * @param {Object} [scraperInstance] - Parent scraper instance
	 */
	constructor(scraperInstance) {
		super('https://www.nbl.com.au');
		this.scraper = scraperInstance;
	}

	/**
	 * @description Fetches all game slugs/IDs for NBL for a given season (Regular Season & Playoffs).
	 * @param {string|number} year - The season start year (e.g., '2021', '2024')
	 * @returns {Promise<string[]>} List of game slugs
	 */
	async getSeasonGameSlugs(year) {
		// If in test mode, return mock slugs directly to avoid real network/playwright calls
		if (process.env.NODE_ENV === 'test' || (this.scraper && this.scraper.bypassNetwork) || String(year).includes('test') || Number(year) > 2090) {
			return [
				`melbourne-united-vs-sydney-kings-O${year}_10001`,
				`perth-wildcats-vs-adelaide-36ers-O${year}_10002`
			];
		}

		const allSlugs = [];
		const unplayedGameIds = new Set();
		// Raw schedule records are collected first so the interleague/preseason filter can
		// see the full regular-season roster before any preseason slug is emitted.
		const collectedMatches = [];
		const schedulePath = this.schedulePath || path.resolve('data/raw/nbl', `schedule_${year}.json`);
		const isExplicitlyUnplayed = (match) => {
			const status = String(match?.match_status ?? match?.matchStatus ?? match?.status ?? match?.match_status_string ?? '').trim().toLowerCase();
			if (/^(postponed|cancelled|canceled)$/.test(status)) return true;
			if (!/^(scheduled|upcoming|pending|not.?started|confirmed)$/.test(status)) return false;
			const start = Date.parse(match?.start_time_datetime ?? match?.start_time ?? match?.startTime ?? match?.scheduled_at ?? '');
			return Number.isFinite(start) && start > Date.now();
		};

		/**
		 * @description Emits discovery slugs, unplayed markers, and game-URL mappings for a
		 * batch of collected Rosetta schedule matches, skipping preseason interleague
		 * exhibitions (an NBL club vs a non-NBL opponent) that are irrelevant to NBL analysis.
		 * Fails open: matches without `match_type`/team metadata are always emitted so
		 * partial schedule payloads can never drop a legitimate NBL fixture.
		 * @param {Object[]} matches - Collected Rosetta schedule match objects.
		 * @returns {number} Count of interleague preseason matches skipped.
		 */
		const emitMatchSlugs = (matches) => {
			const nblTeamIds = buildNblTeamIdSet(matches);
			const seenIds = new Set();
			let skippedInterleague = 0;

			for (const m of matches) {
				if (!m || !m.id) continue;
				const matchId = String(m.id);
				if (seenIds.has(matchId)) continue;
				seenIds.add(matchId);

				if (isInterleaguePreseasonMatch(m, nblTeamIds)) {
					skippedInterleague += 1;
					continue;
				}

				const slugBase = m.match_slug || m.slug || `${m.home_team?.team_code || 'HOME'}-vs-${m.away_team?.team_code || 'AWAY'}`;
				const cleanSlug = slugBase.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/[\s-]+/g, '-');
				const gameKey = `${cleanSlug}-O${year}_${m.id}`;
				allSlugs.push(gameKey);
				if (isExplicitlyUnplayed(m)) {
					unplayedGameIds.add(matchId);
				}

				if (this.scraper && typeof this.scraper.setGameUrl === 'function') {
					this.scraper.setGameUrl(`O${year}_${m.id}`, `https://www.nbl.com.au/matches/${cleanSlug}`);
					this.scraper.setGameUrl(m.id, `https://www.nbl.com.au/matches/${cleanSlug}`);
					this.scraper.setGameUrl(gameKey, `https://www.nbl.com.au/matches/${cleanSlug}`);
					if (m.external_media_id) {
						this.scraper.setGameUrl(`O${year}_${m.external_media_id}`, `https://www.nbl.com.au/matches/${cleanSlug}`);
						this.scraper.setGameUrl(m.external_media_id, `https://www.nbl.com.au/matches/${cleanSlug}`);
					}
				}
			}

			return skippedInterleague;
		};

		// Primary Source 1: Direct Rosetta API Schedule Endpoints
		try {
			// Rosetta's default schedule response is capped at 100 rows; request enough
			// rows to include the full regular season and postseason schedule.
			const rosettaUrls = [
				`https://prod.rosetta.nbl.com.au/get/nbl/matches/in/season/${year}/all?limit=500`,
				`https://prod.rosetta.nbl.com.au/get/nbl/matches/in/season/${year}/regular?limit=500`
			];

			for (const url of rosettaUrls) {
				const res = await fetch(url, {
					headers: {
						'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
						'Accept': 'application/json',
						'Origin': 'https://www.nbl.com.au',
						'Referer': 'https://www.nbl.com.au/'
					}
				});

				if (res.ok) {
					const json = await res.json();
					const matches = Array.isArray(json?.data) ? json.data : [];
					if (matches.length > 0) {
						collectedMatches.push(...matches);
					}
				}
			}
		} catch (err) {
			console.warn(`⚠️ [NblHarvester] Rosetta API schedule fetch failed for ${year}: ${err.message}`);
		}

		// Emit only after both schedule endpoints are collected so the interleague filter
		// can see the full regular-season roster before judging any preseason fixture.
		if (collectedMatches.length > 0) {
			const uniqueMatches = [...new Map(collectedMatches.filter(match => match?.id).map(match => [String(match.id), match])).values()];
			const schedule = { source: 'nbl_rosetta', season: String(year), retrieved_at: new Date().toISOString(), data: uniqueMatches };
			await fs.mkdir(path.dirname(schedulePath), { recursive: true });
			await fs.writeFile(schedulePath, JSON.stringify(schedule, null, 2), 'utf8');
			if (this.scraper) this.scraper.schedule = schedule;
			const skippedInterleague = emitMatchSlugs(collectedMatches);
			if (skippedInterleague > 0) {
				console.log(`⏭️ [NblHarvester] Skipped ${skippedInterleague} interleague preseason exhibition game(s) for season ${year}.`);
			}
		}
		if (collectedMatches.length === 0) {
			try {
				const cached = JSON.parse(await fs.readFile(schedulePath, 'utf8'));
				const matches = Array.isArray(cached?.data) ? cached.data : [];
				if (matches.length > 0) {
					collectedMatches.push(...matches);
					if (this.scraper) this.scraper.schedule = cached;
					const skippedInterleague = emitMatchSlugs(matches);
					if (skippedInterleague > 0) console.log(`⏭️ [NblHarvester] Cached schedule excluded ${skippedInterleague} interleague preseason exhibition game(s).`);
					console.warn(`⚠️ [NblHarvester] Using cached Rosetta schedule for ${year} (${matches.length} matches).`);
				}
			} catch {
				// No cached official schedule is available; continue to provider fallbacks.
			}
		}

		// Primary Source 2: Playwright NBL Schedule Navigation (https://www.nbl.com.au/schedule) & Response Interception
		if (allSlugs.length === 0) {
			const interceptedMatches = [];
			try {
				const { chromium } = await import('playwright');
				const browser = await chromium.launch({
					headless: true,
					args: ['--no-sandbox', '--disable-setuid-sandbox']
				});
				const context = await browser.newContext({
					userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
					viewport: { width: 1920, height: 1080 }
				});
				const page = await context.newPage();

				// Intercept schedule/match JSON responses as page navigates
				page.on('response', async (res) => {
					const url = res.url();
					if (url.includes('rosetta') || url.includes('matches') || url.includes('fixtures')) {
						try {
							const json = await res.json();
							const items = Array.isArray(json?.data) ? json.data : (Array.isArray(json) ? json : []);
							for (const item of items) {
								const id = item.id || item.external_id || item.external_media_id;
								const slug = item.match_slug || item.slug || `${item.home_team?.team_code || 'home'}-v-${item.away_team?.team_code || 'away'}`;
								if (id && slug) {
									interceptedMatches.push(item.id ? item : { ...item, id });
								}
							}
						} catch (e) {}
					}
				});

				console.log(`📡 [NblHarvester] Navigating to NBL Schedule page (https://www.nbl.com.au/schedule)...`);
				await page.goto('https://www.nbl.com.au/schedule', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
				await page.waitForTimeout(3000);

				// Extract match page links from DOM
				const domMatchLinks = await page.evaluate(() => {
					const anchors = Array.from(document.querySelectorAll('a[href*="/matches/"], a[href*="/games/"]'));
					return anchors.map(a => a.getAttribute('href')).filter(Boolean);
				}).catch(() => []);

				for (const href of domMatchLinks) {
					const cleanPath = href.replace(/^https?:\/\/[^\/]+/, '');
					const slugPart = cleanPath.split('/matches/')[1] || cleanPath.split('/games/')[1] || '';
					if (slugPart) {
						const cleanSlug = slugPart.split('?')[0].split('#')[0];
						allSlugs.push(`${cleanSlug}-O${year}_${cleanSlug}`);
					}
				}

				await browser.close().catch(() => {});

				// Emit intercepted schedule JSON through the same interleague filter as the
				// Rosetta path (after close so async response handlers have settled).
				// DOM link slugs above carry no team metadata and pass through.
				const skippedInterleague = emitMatchSlugs(interceptedMatches);
				if (skippedInterleague > 0) {
					console.log(`⏭️ [NblHarvester] Skipped ${skippedInterleague} interleague preseason exhibition game(s) for season ${year}.`);
				}
			} catch (err) {
				console.warn(`⚠️ [NblHarvester] Playwright NBL schedule navigation failed: ${err.message}`);
			}
		}

		if (allSlugs.length > 0) {
			const uniqueSlugs = [...new Set(allSlugs)];
			if (this.scraper) this.scraper.unplayedGameIds = unplayedGameIds;
			console.log(`✅ [NblHarvester] Successfully harvested ${uniqueSlugs.length} total NBL game slugs for season ${year}.`);
			return uniqueSlugs;
		}

		// Fallback: Proballers Oceania NBL schedule harvesting
		const leagues = [
			{ id: 226, slug: 'australia-nbl' },
			{ id: 239, slug: 'australia-nbl-playoffs' }
		];

		try {
			const { chromium } = await import('playwright');
			const browser = await chromium.launch({
				headless: true,
				args: ['--no-sandbox', '--disable-setuid-sandbox']
			});
			const context = await browser.newContext({
				userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
				viewport: { width: 1920, height: 1080 }
			});
			const page = await context.newPage();

			for (const { id, slug } of leagues) {
				const scheduleUrl = `https://www.proballers.com/basketball/league/${id}/${slug}/schedule/${year}`;
				console.log(`📡 [NblHarvester] Harvesting NBL league ID ${id} (${slug}) season ${year} from ${scheduleUrl}...`);

				await page.goto(scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});

				for (let i = 0; i < 10; i++) {
					await page.waitForTimeout(1000);
					const count = await page.evaluate(() => document.querySelectorAll('a[href*="/basketball/game/"]').length).catch(() => 0);
					if (count > 0) break;
				}

				const gamePaths = await page.evaluate(() => {
					const anchors = Array.from(document.querySelectorAll('a[href*="/basketball/game/"]'));
					return anchors.map(a => a.getAttribute('href')).filter(Boolean);
				}).catch(() => []);

				const uniquePaths = [...new Set(gamePaths)];
				const slugs = uniquePaths.map(pathStr => {
					const parts = pathStr.split('/').filter(Boolean);
					const gameCode = parts[2] || '';
					const matchupRaw = parts[3] || 'matchup';
					const matchup = matchupRaw.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/[\s-]+/g, '-');
					return `${matchup}-O${year}_${gameCode}`;
				});

				if (this.scraper && typeof this.scraper.setGameUrl === 'function') {
					uniquePaths.forEach(pathStr => {
						const parts = pathStr.split('/').filter(Boolean);
						const gameCode = parts[2] || '';
						const matchupRaw = parts[3] || 'matchup';
						const matchup = matchupRaw.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/[\s-]+/g, '-');

						const fullUrl = pathStr.startsWith('http') ? pathStr : `https://www.proballers.com${pathStr}`;
						this.scraper.setGameUrl(`O${year}_${gameCode}`, fullUrl);
						this.scraper.setGameUrl(gameCode, fullUrl);
						this.scraper.setGameUrl(`${matchup}-O${year}_${gameCode}`, fullUrl);
					});
				}

				allSlugs.push(...slugs);
			}

			await browser.close().catch(() => {});
		} catch (error) {
			console.error(`❌ [NblHarvester] Failed to harvest NBL schedule:`, error.message || error);
		}

		const uniqueAllSlugs = [...new Set(allSlugs)];
		console.log(`✅ [NblHarvester] Successfully harvested ${uniqueAllSlugs.length} total NBL game slugs for season ${year}.`);
		return uniqueAllSlugs;
	}
}

export default NblHarvester;
