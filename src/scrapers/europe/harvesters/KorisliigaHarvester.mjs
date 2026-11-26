import { HTTPClient } from '#utils';

/**
 * @description Harvester for Finnish Korisliiga schedules from basket.fi Pena REST API.
 * Discovers and collects match IDs across Korisliiga seasons.
 */
export class KorisliigaHarvester extends HTTPClient {
	/**
	 * @constructor
	 * @param {Object} [scraperInstance] - Parent scraper instance
	 */
	constructor(scraperInstance) {
		super('https://basket.fi');
		this.scraper = scraperInstance;
		this.baseUrl = 'https://basket.fi/wp-json/basket/v1/pena-api/api/v1';
		this.korisliigaCompId = 'f874dc00-e92f-5090-beb3-e47826cda185';
		this.scheduleSnapshot = null;
		this.teamRegistry = [];
	}

	/**
	 * @description Fetches all game slugs/IDs for Korisliiga for a given season.
	 * @param {string|number} year - The season start year (e.g. '2024' for 2024-2025)
	 * @returns {Promise<string[]>} List of game slugs
	 */
	async getSeasonGameSlugs(year) {
		const targetYear = String(year);

		// If in test mode, return mock slugs directly to avoid external network calls
		if (process.env.NODE_ENV === 'test' || (this.scraper && this.scraper.bypassNetwork)) {
			return [
				`tampereen-pyrinto-vs-kataja-basket-F${targetYear}_431de40c-bebb-5f53-813d-66c80842ff20`,
				`helsinki-seagulls-vs-salon-vilpas-F${targetYear}_7559e12e-2d04-5266-81b2-9e349f990332`
			];
		}

		console.log(`📡 [KorisliigaHarvester] Harvesting Korisliiga season ${targetYear}...`);

		try {
			// 1. Fetch seasons list for Korisliiga competition
			const seasonsRes = await fetch(`${this.baseUrl}/competitions/${this.korisliigaCompId}/seasons`);
			if (!seasonsRes.ok) {
				throw new Error(`Failed to fetch Korisliiga seasons: ${seasonsRes.status}`);
			}
			const seasonsJson = await seasonsRes.json();
			const seasons = seasonsJson.seasons || [];

			// Match season by start year or year
			const matchedSeason = seasons.find(s =>
				s.season_start_year === targetYear ||
				s.season_year === targetYear ||
				(s.season_name && s.season_name.startsWith(targetYear))
			);

			if (!matchedSeason) {
				console.warn(`⚠️ [KorisliigaHarvester] No Korisliiga season found matching year "${targetYear}"`);
				return [];
			}

			const seasonPublicId = matchedSeason.season_public_id;

			// 2. Fetch games for this season
			const gamesUrl = `${this.baseUrl}/competitions/${this.korisliigaCompId}/seasons/${seasonPublicId}/games`;
			const teamsUrl = `${this.baseUrl}/competitions/${this.korisliigaCompId}/seasons/${seasonPublicId}/teams`;
			const [gamesRes, teamsRes] = await Promise.all([fetch(gamesUrl), fetch(teamsUrl)]);
			if (!gamesRes.ok) {
				throw new Error(`Failed to fetch Korisliiga games: ${gamesRes.status}`);
			}
			const gamesJson = await gamesRes.json();
			const games = gamesJson.games || [];
			this.teamRegistry = teamsRes.ok ? ((await teamsRes.json()).teams || []) : [];
			if (!teamsRes.ok) console.warn(`⚠️ [KorisliigaHarvester] Team registry unavailable: ${teamsRes.status}`);
			this.scheduleSnapshot = {
				source: gamesUrl,
				teamRegistrySource: teamsUrl,
				competitionId: 'korisliiga',
				season: targetYear,
				seasonCode: `F${targetYear}`,
				seasonPublicId,
				retrievedAt: new Date().toISOString(),
				complete: Number.isFinite(Number(gamesJson.count)) ? Number(gamesJson.count) === games.length : null,
				total: Number.isFinite(Number(gamesJson.count)) ? Number(gamesJson.count) : null,
				teams: this.teamRegistry,
				games,
			};

			const slugify = (text) => {
				return String(text || '')
					.toLowerCase()
					.replace(/[^a-z0-9\s-]/g, '')
					.trim()
					.replace(/[\s-]+/g, '-');
			};

			const slugs = [];
			for (const g of games) {
				if (!g || !g.game_public_id) continue;
				// Filter out unplayed/future games (status SCHEDULED or IN_PROGRESS, or missing final scores)
				const isPlayed = g.status === 'CONFIRMED' || (g.score_a !== null && g.score_b !== null && g.status !== 'SCHEDULED');
				if (!isPlayed) continue;

				const gameId = g.game_public_id;
				const homeName = g.team_a_name_en || g.team_a_name_fi || 'home';
				const awayName = g.team_b_name_en || g.team_b_name_fi || 'away';

				const homeSlug = slugify(homeName);
				const awaySlug = slugify(awayName);

				const slug = `${homeSlug}-vs-${awaySlug}-F${targetYear}_${gameId}`;
				slugs.push(slug);

				if (this.scraper && typeof this.scraper.setGameMetadata === 'function') {
					this.scraper.setGameMetadata(gameId, {
						competitionPublicId: this.korisliigaCompId,
						seasonPublicId,
						gamePublicId: gameId,
						gameData: g
					});
				}
			}

			console.log(`✅ [KorisliigaHarvester] Successfully harvested ${slugs.length} Korisliiga game slugs for season ${targetYear}.`);
			return slugs;
		} catch (error) {
			console.error(`❌ [KorisliigaHarvester] Failed to harvest Korisliiga schedule:`, error.message || error);
			return [];
		}
	}
}

export default KorisliigaHarvester;
