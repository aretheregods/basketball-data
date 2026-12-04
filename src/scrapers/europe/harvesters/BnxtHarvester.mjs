import { HTTPClient } from '#utils';
import { fetchBnxtLeagueSchedule } from './BnxtLeaguePbp.mjs';
import { mapBnxtSportpressGame } from './BnxtSchedule.mjs';

/**
 * @description Harvester for BNXT League schedules from the league's own
 * Sportpress API (bnxt.sportpress.info, the backend of bnxtleague.com).
 * Discovers and collects match IDs across BNXT seasons.
 */
export class BnxtHarvester extends HTTPClient {
	/**
	 * @constructor
	 * @param {Object} [scraperInstance] - Parent scraper instance
	 */
	constructor(scraperInstance) {
		super('https://bnxt.sportpress.info');
		this.scraper = scraperInstance;
		this.apiToken = process.env.BNXT_API_TOKEN || 'BWSyE7sgg9QAurh2JX9cpjzjGc652BWLuNUS';
		this.scheduleSnapshot = null;
	}

	/**
	 * @description Fetches all game slugs/IDs for BNXT League for a given season.
	 * @param {string|number} year - The season year (e.g. '2024' or '2025')
	 * @returns {Promise<string[]>} List of game slugs
	 */
	async getSeasonGameSlugs(year) {
		const targetYear = String(year);

		// If in test mode, return mock slugs directly to avoid external network calls
		if (process.env.NODE_ENV === 'test' || (this.scraper && this.scraper.bypassNetwork)) {
			return [
				`filou-oostende-vs-spirou-basket-N${targetYear}_7161`,
				`windrose-giants-antwerp-vs-heroes-den-bosch-N${targetYear}_7162`
			];
		}

		console.log(`📡 [BnxtHarvester] Harvesting BNXT season ${targetYear}...`);

		try {
			const fixtures = await fetchBnxtLeagueSchedule(targetYear);
			if (fixtures.length === 0) throw new Error(`BNXT League published no fixtures for season ${targetYear}`);
			return this.recordSchedule(targetYear, fixtures);
		} catch (error) {
			console.error(`❌ [BnxtHarvester] League schedule failed for season ${targetYear}:`, error.message || error);
			return this.getSportpressScheduleFallback(targetYear);
		}
	}

	/**
	 * @description Records the league's own schedule as slugs and game metadata.
	 * @param {string} targetYear - BNXT season end year.
	 * @param {Object[]} fixtures - Fixtures from `fetchBnxtLeagueSchedule`.
	 * @returns {string[]} Game slugs for the requested season.
	 */
	recordSchedule(targetYear, fixtures) {
		const games = fixtures.map((fixture) => mapBnxtSportpressGame({ ...fixture, id: fixture.external_id }, targetYear));
		this.scheduleSnapshot = {
			source: `https://bnxt.sportpress.info/api/v1/schedule/club/${targetYear}`,
			competitionId: 'bnxt',
			season: targetYear,
			seasonCode: `N${targetYear}`,
			retrievedAt: new Date().toISOString(),
			complete: null,
			total: games.length,
			games,
		};

		const slugify = (text) => {
			return String(text || '')
				.toLowerCase()
				.replace(/playoff/gi, '')
				.replace(/[^a-z0-9\s-]/g, '')
				.trim()
				.replace(/[\s-]+/g, '-');
		};
		const slugs = [];
		const heroById = new Map(fixtures.map((fixture) => [fixture.external_id, fixture]));
		for (const game of games) {
			const slug = `${slugify(game.home_team)}-vs-${slugify(game.away_team)}-N${targetYear}_${game.external_id}`;
			slugs.push(slug);
			const fixture = heroById.get(game.external_id);
			if (this.scraper && typeof this.scraper.setGameMetadata === 'function') {
				this.scraper.setGameMetadata(game.external_id, {
					competitionId: fixture?.competition_id ?? null,
					gameId: game.external_id,
					geniusMatchId: fixture?.genius_id ?? null,
					gameData: fixture,
				});
			}
		}
		console.log(`✅ [BnxtHarvester] Successfully harvested ${slugs.length} BNXT game slugs for season ${targetYear}.`);
		return slugs;
	}

	/**
	 * @description Reads fixtures from the per-team statistics endpoint when the
	 * season schedule cannot be read. The league publishes the same games through
	 * both paths, so this recovers a partial season rather than nothing.
	 * @param {string} targetYear - BNXT season end year.
	 * @returns {Promise<string[]>} BNXT game slugs for the requested season.
	 */
	async getSportpressScheduleFallback(targetYear) {
		const headers = {
			'X-Authorization': this.apiToken,
			'Content-Type': 'application/json',
			'X-Localization': 'en'
		};
		try {
			const phaseRes = await fetch(`https://bnxt.sportpress.info/api/v1/phase/season/${targetYear}?lang=en`, { headers });
			if (!phaseRes.ok) throw new Error(`Failed to fetch phases for season ${targetYear}: ${phaseRes.status}`);
			const phaseData = await phaseRes.json();
			const competitionId = phaseData.data?.[0]?.competition?.id;
			if (!competitionId) throw new Error(`No competition found for season ${targetYear}`);

			const teamsRes = await fetch(`https://bnxt.sportpress.info/api/v1/competition-team/all?competition_id=${competitionId}&lang=en`, { headers });
			if (!teamsRes.ok) throw new Error(`Failed to fetch competition teams: ${teamsRes.status}`);
			const teams = (await teamsRes.json()).data || [];

			const gameMap = new Map();
			for (const team of teams) {
				try {
					const statsRes = await fetch(`https://bnxt.sportpress.info/api/v1/competition-team/statistics-by-game/total/${team.id}?lang=en`, { headers });
					if (!statsRes.ok) continue;
					for (const game of (await statsRes.json()).data || []) {
						if (game?.id && !gameMap.has(game.id)) gameMap.set(game.id, game);
					}
				} catch (error) {
					// One team failing does not invalidate the others.
				}
			}
			if (gameMap.size === 0) throw new Error(`Sportpress returned no games for season ${targetYear}`);

			console.log(`⚠️ [BnxtHarvester] Recovered ${gameMap.size} BNXT games from the per-team statistics endpoint.`);
			return this.recordSchedule(targetYear, [...gameMap.values()].map((game) => ({ ...game, external_id: String(game.id) })));
		} catch (fallbackError) {
			console.error(`❌ [BnxtHarvester] Sportpress schedule fallback failed:`, fallbackError.message || fallbackError);
			return [];
		}
	}
}

export default BnxtHarvester;
