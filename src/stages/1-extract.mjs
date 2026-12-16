import fs from 'fs/promises';
import path from 'path';
import { validateSchema, BaseNormalizer, assertPbpSupported, dataPath } from '#utils';
import { getEuropeGamePrefix } from '../scrapers/europe/europe.mjs';
import { isFinalNbaPbpPayload } from '../scrapers/nba/harvesters/NbaPbpHarvester.mjs';
import { scheduleEntries, selectStaleIds, writeWindowManifest } from '../utils/refreshWindow.mjs';

/**
 * How long a cached box score stays untrusted.
 *
 * A capture taken while a game was in progress is a valid JSON document with a real
 * partial score, so the cache cannot tell it from a finished game by content alone. Games
 * captured inside this window are re-fetched on the next refresh, because they are the
 * only ones still able to change; anything older is settled.
 */
const RECENT_BOXSCORE_REFETCH_MS = 36 * 60 * 60 * 1000;

const PBP_ROW_KEYS = [
	'Rows', 'rowSet', 'actions', 'plays', 'PlayByPlays', 'jugadas', 'events',
	'play_by_play', 'playByPlay', 'period_scores', 'periodScores',
	'FirstQuarter', 'SecondQuarter', 'ThirdQuarter', 'ForthQuarter', 'FourthQuarter',
	'ExtraTime', 'ExtraTime1', 'ExtraTime2', 'ExtraTime3',
];

/** A raw PBP wrapper is only useful when it contains event rows or period summaries. */
export function hasPbpContent(payload) {
	if (Array.isArray(payload)) return payload.length > 0;
	if (!payload || typeof payload !== 'object') return false;
	for (const key of PBP_ROW_KEYS) {
		const value = payload[key];
		if (Array.isArray(value) && value.length > 0) return true;
		if (value && typeof value === 'object' && !Array.isArray(value) && hasPbpContent(value)) return true;
	}
	for (const key of ['pbp', 'data', 'game', 'resultSets']) {
		const value = payload[key];
		if (key === 'resultSets' && Array.isArray(value)) {
			if (value.some((set) => Array.isArray(set?.rowSet) && set.rowSet.length > 0)) return true;
			continue;
		}
		if (value && typeof value === 'object' && hasPbpContent(value)) return true;
	}
	return false;
}

/**
 * @description Reads the season year encoded in a harvested game slug.
 * Every league stamps the season into the slug immediately before the identifier
 * suffix (e.g. `CBA2026_100110655`, `matchup-N2024_7161`, `club-vs-club-F2026_<uuid>`).
 * NBA and WNBA use bare numeric ids that embed a two-digit season, so they have no
 * four-digit token and return null (those leagues are validated by season-aware ids).
 * @param {string} slug - Harvested game slug or id
 * @returns {number|null} Four-digit season year, or null when the slug carries none
 */
export function extractSlugSeason(slug) {
	const clean = String(slug || '').trim();
	if (!clean) return null;
	const idPart = clean.split('_')[0];
	const tail = idPart.split('-').pop() || '';
	// A bare numeric game id (NBA/WNBA) ends in digits that can contain a `20xx`
	// substring by accident. Only a token that carries a letter stamps a season.
	if (!/[A-Za-z]/.test(tail)) return null;
	const tailMatch = tail.match(/(20\d{2})/);
	if (tailMatch) return Number(tailMatch[1]);
	const anyMatch = idPart.match(/(20\d{2})/);
	return anyMatch ? Number(anyMatch[1]) : null;
}

/**
 * @description Fails a harvest whose game slugs belong to a different season than the one
 * requested. A day-scoped or season-agnostic provider feed silently returns its current
 * season when asked for an old one (the B.League 2025 spillover), so extraction must assert
 * the requested season rather than trusting the request.
 * @param {string[]} slugs - Harvested game slugs
 * @param {string|number} year - Requested season year
 * @param {string} league - League identifier, used in the error message
 * @returns {{ checked: number, skipped: number }} Counts of asserted and unassertable slugs
 * @throws {Error} When any slug encodes a season other than the requested year
 */
export function assertSlugsMatchSeason(slugs, year, league) {
	const requested = Number(String(year).trim());
	const list = Array.isArray(slugs) ? slugs : [];
	if (!Number.isFinite(requested)) return { checked: 0, skipped: list.length };
	const mismatched = [];
	let checked = 0;
	let skipped = 0;
	for (const slug of list) {
		const season = extractSlugSeason(slug);
		if (season == null) {
			skipped++;
			continue;
		}
		checked++;
		if (season !== requested) mismatched.push(`${slug} (season ${season})`);
	}
	if (mismatched.length > 0) {
		const examples = mismatched.slice(0, 5).join(', ');
		throw new Error(
			`Season mismatch for ${String(league).toUpperCase()} - ${requested}: ` +
			`${mismatched.length}/${checked} harvested games belong to another season (${examples}). ` +
			'Refusing to ingest a spillover season; the provider ignored the requested year.'
		);
	}
	return { checked, skipped };
}

/**
 * @description Runs the extraction stage: fetches the season game log, retrieves game IDs,
 * downloads raw traditional box score payloads, validates them against the JSON schema,
 * and saves them straight to disk without any data transformation.
 *
 * @param {Object} scraper - The scraper client instance
 * @param {function(string): string} scraper.getGameEndpoint - Gets the endpoint for a given game ID
 * @param {function(string): string} scraper.getGameUrl - Gets the complete URL for a given game ID
 * @param {function(string, Object=, number=, number=): Promise<any>} scraper.request - Makes HTTP request
 * @param {function(string|number): Promise<any>} scraper.getSeasonGameSlugs - Fetches game slugs for a season
 * @param {string[]} scraper.gameSlugs - Array of fetched game slugs
 * @param {string} league - The lowercase league identifier (e.g., 'wnba')
 * @param {string|number} year - The season year (e.g., '2023')
 * @returns {Promise<string[]>} - Array of scraped game IDs
 * @throws {Error} - If extraction or file operations fail
 */
export async function extractStage(scraper, league, year, options = {}) {
	const isPbp = options.boxscoreType === 'pbp' || options.type === 'pbp';
	// Fast-fail before the schedule request: an unsupported league would otherwise fetch its
	// whole season and write zero play-by-play files (e.g. 780 B.League requests).
	if (isPbp) {
		assertPbpSupported(league, 'pbp');
	}
	console.log(`📥 Starting Stage 1 [EXTRACT] for ${league.toUpperCase()} - ${year}${isPbp ? ' (PBP)' : ''}`);

	// Determine competition subdirectory for European PBP or general league directory
	let outputDir;
	if (isPbp) {
		if (league.toLowerCase().startsWith('europe')) {
			const comp = (options.competitions || options.competition || 'euroleague').toLowerCase();
			let subFolder = 'euroleague';
			if (comp === 'lnb' || (comp.includes('lnb') && !comp.includes('acb'))) {
				subFolder = 'lnb';
			} else if (comp.includes('acb')) {
				subFolder = 'acb';
			} else if (comp.includes('lba')) {
				subFolder = 'lba';
			} else if (comp.includes('gbl')) {
				subFolder = 'gbl';
			} else if (comp.includes('bbl')) {
				subFolder = 'bbl';
			} else if (comp.includes('lkl')) {
				subFolder = 'lkl';
			} else if (comp.includes('aba')) {
				subFolder = 'aba';
			} else if (comp.includes('bnxt')) {
				subFolder = 'bnxt';
			} else if (comp.includes('korisliiga') || comp.includes('korisliiga')) {
				subFolder = 'korisliiga';
			} else if (comp.includes('eurocup')) {
				subFolder = 'eurocup';
			} else if (comp.includes('bcl')) {
				subFolder = 'bcl';
			}
			outputDir = dataPath('raw', 'europe', 'pbp', subFolder, String(year));
		} else {
			outputDir = dataPath('raw', league, 'pbp', String(year));
		}
	} else {
		outputDir = dataPath('raw', league, String(year));
	}
	await fs.mkdir(outputDir, { recursive: true });

	// 1. Fetch game slugs/keys for the given season
	await scraper.getSeasonGameSlugs(year);
	// Refuse a harvest that silently returned another season (spillover feed).
	const seasonAudit = assertSlugsMatchSeason(scraper.gameSlugs, year, league);
	if (seasonAudit.checked > 0) {
		console.log(`✅ Season assertion: ${seasonAudit.checked} slugs match ${year}${seasonAudit.skipped > 0 ? ` (${seasonAudit.skipped} slugs carry no season token)` : ''}.`);
	}
	const scheduleSnapshots = scraper.schedules || (scraper.schedule ? [scraper.schedule] : []);
	if (!isPbp && league.toLowerCase().startsWith('europe')) {
		for (const snapshot of scheduleSnapshots) {
			if (!Array.isArray(snapshot?.games) || snapshot.games.length === 0) continue;
			const competitionId = String(snapshot.competitionId || 'euroleague').toLowerCase();
			const schedulePath = dataPath('raw', 'europe', `schedule_${competitionId}_${year}.json`);
			await fs.mkdir(path.dirname(schedulePath), { recursive: true });
			await fs.writeFile(schedulePath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
			console.log(`💾 Persisted ${snapshot.complete === true ? 'complete' : 'source-returned'} ${competitionId} schedule (${snapshot.games.length} games) to ${schedulePath}`);
		}
	}

	if (!scraper.gameSlugs || scraper.gameSlugs.length === 0) {
		console.log(`⚠️ No games found for ${league.toUpperCase()} - ${year}`);
		return [];
	}

	// Helper function to extract full game ID from slug (preserving UUID hyphens)
	const extractGameIdFromSlug = (slug) => {
		if (!slug || typeof slug !== 'string') return '';
		const clean = slug.trim();
		// Match standard competition prefix segment: -L2026_..., -A2025_..., -E2025_..., -BCLA2024_..., -O2021_...
		const prefixMatch = clean.match(/(?:^|-)([A-Za-z]{1,5}\d{2,4}_.+)$/);
		if (prefixMatch) {
			return prefixMatch[1];
		}
		// If slug contains an underscore, split at last hyphen before underscore
		const underscoreIdx = clean.indexOf('_');
		if (underscoreIdx !== -1) {
			const lastHyphenBeforeUnderscore = clean.lastIndexOf('-', underscoreIdx);
			if (lastHyphenBeforeUnderscore !== -1) {
				return clean.substring(lastHyphenBeforeUnderscore + 1);
			}
			return clean;
		}
		// Fallback for simple slugs without underscores
		return clean.split('-').pop();
	};

	// 2. Extract unique game IDs from slugs
	let gameIds = [...new Set(scraper.gameSlugs.map(extractGameIdFromSlug))].filter(Boolean);

	// Sort game IDs numerically (with fallback to alphabetical localeCompare for alphanumeric IDs)
	// to ensure extraction runs in actual chronological/numerical order (e.g., October games first).
	gameIds.sort((a, b) => {
		const numA = parseInt(a, 10);
		const numB = parseInt(b, 10);
		if (!isNaN(numA) && !isNaN(numB)) {
			return numA - numB;
		}
		return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
	});

	/** @type {{since: string, ids: string[]}|null} */
	let windowToWrite = null;

	// A game the catalog already calls final cannot change, so it is skipped before its page
	// is opened. The list comes from the published databases, which is the only record a
	// runner without local state has of what it already holds.
	if (options.skipGameIds instanceof Set && options.skipGameIds.size > 0) {
		const before = gameIds.length;
		gameIds = gameIds.filter((id) => !options.skipGameIds.has(String(id)));
		console.log(`📚 Published catalog: skipping ${before - gameIds.length} of ${before} game(s) the API already serves as final.`);
		windowToWrite = { since: options.since ?? '', ids: gameIds };
	}

	// A window keeps a refresh proportional to the games that can still change. The schedule
	// this run just harvested dates each game, so a settled game before the window is skipped
	// before its page is opened. A game with no readable date stays eligible: an unreadable
	// schedule must never silently drop a game, it may only cost a download.
	if (options.since) {
		const { stale, dated, undated } = selectStaleIds(scheduleEntries(scheduleSnapshots), options.since);
		if (dated === 0) {
			console.warn(`⚠️ --since=${options.since} was requested, but this league's schedule carries no readable dates; every game stays eligible.`);
		} else {
			const before = gameIds.length;
			gameIds = gameIds.filter((id) => !stale.has(id));
			console.log(`🪟 Window ${options.since}: skipping ${before - gameIds.length} of ${before} settled games (${dated} dated schedule rows${undated > 0 ? `, ${undated} undated kept` : ''}).`);
			windowToWrite = { since: options.since, ids: gameIds };
		}
	}

	console.log(`🔍 Found ${gameIds.length} unique game IDs to scrape.`);

	if (windowToWrite && !isPbp) {
		// The transform pass reads this instead of walking the season, so a `--step=transform`
		// run stays inside the same window the extract pass used.
		await writeWindowManifest(outputDir, windowToWrite);
	}

	// Helper to resolve European PBP subfolder cleanly
	const resolveEuropePbpSubfolder = (id) => {
		const prefix = getEuropeGamePrefix(id);
		if (prefix === 'A' || id.includes('_acb_')) return 'acb';
		if (prefix === 'L' || id.includes('_lnb_')) return 'lnb';
		if (prefix === 'I' || id.includes('_lba_')) return 'lba';
		if (prefix === 'G' || id.includes('_gbl_')) return 'gbl';
		if (prefix === 'D' || id.includes('_bbl_')) return 'bbl';
		if (prefix === 'K' || id.includes('_lkl_')) return 'lkl';
		if (prefix === 'V' || id.includes('_aba_')) return 'aba';
		if (prefix === 'N' || id.includes('_bnxt_')) return 'bnxt';
		if (prefix === 'F' || id.includes('_korisliiga_')) return 'korisliiga';
		if (prefix === 'U' || id.includes('_eurocup_')) return 'eurocup';
		if (prefix === 'B' || id.includes('_bcl_')) return 'bcl';
		return 'euroleague';
	};

	// 3. Download and save raw payload for each game
	for (const gameId of gameIds) {
		// NBL, B.League & CBA schedule metadata lets us skip clearly scheduled fixtures before opening a game page.
		// Missing metadata remains eligible so discovery never silently drops potentially played games.
		if (league.toLowerCase().startsWith('nbl') &&
			scraper.unplayedGameIds?.has(String(gameId).replace(/^O\d{4}_/, ''))) {
			console.log(`⏭️ Game ID: ${gameId} is scheduled and has not started. Skipping ${isPbp ? 'PBP' : 'boxscore'} request.`);
			continue;
		}
		if (league.toLowerCase().startsWith('bleague') &&
			scraper.unplayedGameIds?.has(String(gameId).replace(/^BLEAGUE\d{4}_/, ''))) {
			console.log(`⏭️ Game ID: ${gameId} is scheduled and has not started. Skipping ${isPbp ? 'PBP' : 'boxscore'} request.`);
			continue;
		}
		if (league.toLowerCase().startsWith('cba') &&
			scraper.unplayedGameIds?.has(String(gameId).replace(/^CBA\d{4}_/, ''))) {
			console.log(`⏭️ Game ID: ${gameId} is scheduled and has not started. Skipping ${isPbp ? 'PBP' : 'boxscore'} request.`);
			continue;
		}
		let targetOutputDir = outputDir;
		if (isPbp && league.toLowerCase().startsWith('europe')) {
			const subFolder = resolveEuropePbpSubfolder(gameId);
			targetOutputDir = dataPath('raw', league.includes('_test') ? league : 'europe', 'pbp', subFolder, String(year));
			await fs.mkdir(targetOutputDir, { recursive: true });
		}
		const filePath = path.join(targetOutputDir, `${gameId}.json`);

		// Cache check: skip if the file already exists, is non-empty, and contains valid played data
		try {
			const stats = await fs.stat(filePath);
			if (!options.refresh && stats.size > 0) {
				const content = await fs.readFile(filePath, 'utf8');
				const parsed = JSON.parse(content);
				if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
					// Verify that for PBP runs, the cached payload is a valid non-empty PBP payload
					if (isPbp) {
						// EuroLeague/EuroCup captures carry the provider box score beside the
						// play-by-play because it is the only declaration of the starting five.
						// A capture written before the box joined the payload cannot seed a
						// lineup, so it is incomplete and must be refetched rather than
						// reused as if it were a finished capture.
						// Only EuroLeague and EuroCup captures carry a box score; the other
						// European competitions reconstruct lineups from their own feeds.
						const isEuroleaguePbp = league.toLowerCase().startsWith('europe')
							&& /^(?:E|U)\d{2,4}_/.test(String(gameId));
						const missingBox = isEuroleaguePbp && !(parsed && typeof parsed === 'object' && parsed.box);
						// The NBA game page caches a live snapshot while a game is in progress. Once the
						// schedule marks that game final, a capture that stops before the fourth period is
						// incomplete: the transform would reject it for a score mismatch and the game would
						// silently have no events. Refetch instead of trusting it.
						const expectsFinalNbaPbp = league.toLowerCase().startsWith('nba')
							&& scraper.finalGameIds?.has(String(gameId)) === true;
						const partialFinalNbaPbp = expectsFinalNbaPbp && hasPbpContent(parsed)
							&& !isFinalNbaPbpPayload(parsed);
						// A period-summary capture carries a dozen synthetic "actions" that
						// look like PBP rows to the shape check but cannot seed stints. It is a
						// fallback, not a capture, so it never suppresses a provider fetch.
						const periodSummaryOnly = isPbp && parsed?.source === 'period_scores';
						if (hasPbpContent(parsed) && !missingBox && !partialFinalNbaPbp && !periodSummaryOnly) {
							console.log(`⏭️ Game ID: ${gameId} already exists in raw PBP cache. Skipping...`);
							continue;
						}
						if (missingBox) {
							console.warn(`⚠️ Cached PBP for ${gameId} has no provider box score; refetching the complete capture.`);
							await fs.rm(filePath, { force: true });
						} else if (partialFinalNbaPbp) {
							console.warn(`⚠️ Cached PBP for ${gameId} stops before the final period; refetching the complete capture.`);
							await fs.rm(filePath, { force: true });
						} else {
							console.warn(periodSummaryOnly
								? `⚠️ Cached PBP for ${gameId} is a period summary, not an event feed; retrying extraction.`
								: `⚠️ Cached PBP for ${gameId} contains no event or period-summary rows; retrying extraction.`);
							await fs.rm(filePath, { force: true });
						}
					} else {
						// For boxscore runs, verify that the game is NOT unplayed.
						//
						// `isGameUnplayed` only separates never-started fixtures from anything with a
						// result, so a capture written while the game was in progress counts as played
						// and would be reused forever. A refresh that runs during a game therefore pins
						// that game's mid-game score and leaves it looking unfinished long after it
						// ended. Captures from the recent window are re-fetched instead: they are the
						// only ones that can still be settled, and they are a handful per league.
						const capturedRecently = Date.now() - stats.mtimeMs < RECENT_BOXSCORE_REFETCH_MS;
						if (!BaseNormalizer.isGameUnplayed(parsed, league)) {
							if (!capturedRecently) {
								console.log(`⏭️ Game ID: ${gameId} already exists in raw cache. Skipping...`);
								continue;
							}
							console.log(`♻️ Game ID: ${gameId} was captured recently; refetching so a live snapshot cannot stand in for the result.`);
						}
					}
				}
			}
		} catch (e) {
			// File does not exist or is invalid, proceed with extraction
		}

		try {
			let rawData;
			if (isPbp) {
				console.log(`🛰️ Fetching raw PBP for Game ID: ${gameId}...`);
				if (typeof scraper.fetchPbp === 'function') {
					// A finished game needs a finished capture: a page snapshot taken mid-game is not
					// authoritative once the catalog marks the game final.
					const expectFinal = scraper.finalGameIds?.has(String(gameId)) === true;
					rawData = await scraper.fetchPbp(gameId, year, { expectFinal });
				} else {
					const url = typeof scraper.getPbpUrl === 'function' ? scraper.getPbpUrl(gameId) : scraper.getGameUrl(gameId);
					rawData = await scraper.request(url, {}, 3, 5000);
				}
				let schemaFolder = league.toLowerCase();
				if (schemaFolder.includes('_test')) {
					schemaFolder = schemaFolder.split('_test')[0];
				}
				if (schemaFolder.startsWith('wnba')) {
					schemaFolder = 'wnba';
				} else if (schemaFolder.startsWith('nba')) {
					schemaFolder = 'nba';
				} else if (schemaFolder.startsWith('nbl')) {
					schemaFolder = 'nbl';
				} else if (schemaFolder.startsWith('europe')) {
					schemaFolder = 'europe';
				} else if (schemaFolder.startsWith('bleague')) {
					schemaFolder = 'bleague';
				} else if (schemaFolder.startsWith('cba')) {
					schemaFolder = 'cba';
				}
				validateSchema(`${schemaFolder}/pbp.json`, rawData);
			} else {
				const endpoint = scraper.getGameEndpoint(gameId);
				const url = scraper.getGameUrl(gameId);
				console.log(`🛰️ Fetching raw boxscore for Game ID: ${gameId}...`);
				rawData = await scraper.request(url, {}, 3, 5000);

				// Validate response against schema
				let schemaFolder = league;
				if (league.toLowerCase().startsWith('europe')) {
					schemaFolder = 'europe';
				} else if (league.toLowerCase().startsWith('mexico')) {
					schemaFolder = 'mexico';
				} else if (league.toLowerCase().startsWith('canada')) {
					schemaFolder = 'canada';
				} else if (league.toLowerCase().startsWith('puertorico')) {
					schemaFolder = 'puertorico';
				} else if (league.toLowerCase().startsWith('southamerica')) {
					schemaFolder = 'southamerica';
				} else if (league.toLowerCase().startsWith('nbl')) {
					schemaFolder = 'nbl';
				} else if (league.toLowerCase().startsWith('asia')) {
					schemaFolder = 'asia';
				} else if (league.toLowerCase().startsWith('bleague')) {
					schemaFolder = 'bleague';
				} else if (league.toLowerCase().startsWith('cba')) {
					schemaFolder = 'cba';
				}
				validateSchema(`${schemaFolder}/boxscore.json`, rawData);
			}

			if (!isPbp && BaseNormalizer.isGameUnplayed(rawData, league)) {
				console.log(`⚠️ Game ID: ${gameId} is currently unplayed. Skipping cache file creation.`);
			} else if (isPbp) {
				// The Korisliiga harvester writes its provider payload to the immutable
				// `.sportradar_widget.json` capture itself. Writing the same payload to
				// the plain `.json` path would make the transform read the game twice.
				const widgetCaptureExists = rawData?.source === 'sportradar_widget_pbp'
					&& await fs.stat(path.join(targetOutputDir, `${gameId}.sportradar_widget.json`)).then(() => true, () => false);
				if (widgetCaptureExists) {
					console.log(`💾 Provider widget capture already on disk for ${gameId}; skipping duplicate plain cache.`);
				} else if (hasPbpContent(rawData)) {
					await fs.writeFile(filePath, JSON.stringify(rawData, null, 2), 'utf8');
					console.log(`💾 Saved raw data to ${filePath}`);
				} else {
					console.log(`⚠️ Game ID: ${gameId} returned 0 PBP actions. Skipping empty cache file creation.`);
				}
			} else {
				await fs.writeFile(filePath, JSON.stringify(rawData, null, 2), 'utf8');
				console.log(`💾 Saved raw data to ${filePath}`);
			}

			// Add a short randomized delay to prevent rate-limiting (skipped in testing)
			if (process.env.NODE_ENV !== 'test') {
				const baseDelay = league.toLowerCase().startsWith('nbl') ? 1500 : 1000;
				const delay = baseDelay + Math.floor(Math.random() * 1000);
				await new Promise(resolve => setTimeout(resolve, delay));
			}
		} catch (error) {
			console.error(`❌ Failed to extract/save ${isPbp ? 'PBP' : 'box score'} for Game ID ${gameId}:`, error.message || error);
			if (league.toLowerCase().startsWith('europe')) {
				console.warn(`⚠️ Warning: Bypassing extraction failure for European game ${gameId} to prevent pipeline crash. Writing fallback unplayed skeleton...`);
				let fallback;
				let schemaFolder = 'europe';
				if (isPbp) {
					const subFolder = resolveEuropePbpSubfolder(gameId);
					if (subFolder === 'aba') {
						fallback = { gameId, competitionId: `ABA${year}`, seasonYear: String(year), actions: [] };
					} else if (subFolder === 'acb') {
						fallback = { gameId, competitionId: `ACB${year}`, seasonYear: String(year), jugadas: [] };
					} else if (subFolder === 'lnb') {
						fallback = { gameId, competitionId: `LNB${year}`, seasonYear: String(year), actions: [] };
					} else if (subFolder === 'lba') {
						fallback = { gameId, competitionId: `LBA${year}`, seasonYear: String(year), pbp: { actions: [] } };
					} else if (subFolder === 'gbl') {
						fallback = { gameId, competitionId: `GBL${year}`, seasonYear: String(year), events: [] };
					} else if (subFolder === 'bbl') {
						fallback = { gameId, competitionId: `BBL${year}`, seasonYear: String(year), actions: [] };
					} else if (subFolder === 'lkl') {
						fallback = { gameId, competitionId: `LKL${year}`, seasonYear: String(year), actions: [] };
					} else if (subFolder === 'bnxt') {
						fallback = { gameId, competitionId: `BNXT${year}`, seasonYear: String(year), actions: [] };
					} else if (subFolder === 'korisliiga') {
						fallback = { gameId, competitionId: `KORISLIIGA${year}`, seasonYear: String(year), actions: [] };
					} else {
						fallback = { seasonCode: String(year), pbp: { Rows: [] }, points: { Rows: [] } };
					}
					validateSchema(`${schemaFolder}/pbp.json`, fallback);
				} else {
					fallback = {
						gameId,
						competitionId: gameId.startsWith('U') ? 'eurocup' : (gameId.startsWith('B') ? 'bcl' : 'euroleague'),
						seasonId: String(year),
						gameDate: "",
						homeTeam: { teamId: "", teamName: "Unplayed", score: 0, players: [] },
						awayTeam: { teamId: "", teamName: "Unplayed", score: 0, players: [] }
					};
					validateSchema(`${schemaFolder}/boxscore.json`, fallback);
				}
				await fs.writeFile(filePath, JSON.stringify(fallback, null, 2), 'utf8');
			} else {
				console.warn(`⚠️ Warning: Skipping Game ID ${gameId} due to extraction failure. Loop will continue...`);
			}
		}
	}

	console.log(`✅ Stage 1 [EXTRACT] complete. Processed ${gameIds.length} games.\n`);
	return gameIds;
}
