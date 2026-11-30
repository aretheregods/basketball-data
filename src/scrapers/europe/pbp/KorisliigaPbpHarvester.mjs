import fs from 'node:fs/promises';
import path from 'node:path';
import { HTTPClient } from '#utils';
import { KorisliigaHarvester } from '../harvesters/KorisliigaHarvester.mjs';

/**
 * @description Harvester for Finnish Korisliiga Play-by-Play data.
 * Retrieves provider-native events when available. The Basket.fi game endpoint currently
 * exposes period totals only; those are retained as summaries and never fabricated into events.
 */
export class KorisliigaPbpHarvester extends HTTPClient {
	/**
	 * @constructor
	 * @param {Object} [options={}] - Harvester options
	 */
	constructor(options = {}) {
		super('https://basket.fi', {
			'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
			'accept': 'application/json, text/plain, */*'
		});
		this.bypassNetwork = options.bypassNetwork || false;
		this.baseUrl = 'https://basket.fi/wp-json/basket/v1/pena-api/api/v1';
		this.korisliigaCompId = 'f874dc00-e92f-5090-beb3-e47826cda185';
		this.korisliigaHarvester = new KorisliigaHarvester(this);
		this.seasonMap = new Map();
	}

	/**
	 * @description Parses game code and season year from a Korisliiga game ID.
	 * Formats:
	 *  - tampereen-pyrinto-vs-kataja-basket-F2024_431de40c-bebb-5f53-813d-66c80842ff20
	 *  - F2024_431de40c-bebb-5f53-813d-66c80842ff20
	 *  - 431de40c-bebb-5f53-813d-66c80842ff20
	 * @param {string} gameId
	 * @param {string|number} [defaultYear='2024']
	 * @returns {{ competitionId: string, seasonCode: string, gameCode: string, seasonYear: string }}
	 */
	parseGameId(gameId, defaultYear = '2024') {
		const clean = String(gameId || '').trim();
		let gameCode = clean;
		let seasonYear = String(defaultYear);

		if (clean.includes('_')) {
			const parts = clean.split('_');
			const keyPart = parts[0] || 'F2024';
			gameCode = parts[1] || '1';

			const match = keyPart.match(/(?:-)?F(\d{4})$/i);
			if (match) {
				seasonYear = match[1];
			} else if (keyPart.startsWith('F')) {
				seasonYear = keyPart.substring(1);
			}
		} else if (clean.includes('-')) {
			const parts = clean.split('-');
			const lastPart = parts[parts.length - 1];
			if (lastPart.includes('_')) {
				return this.parseGameId(lastPart, defaultYear);
			}
		}

		return {
			competitionId: `KORISLIIGA${seasonYear}`,
			seasonCode: `KORISLIIGA${seasonYear}`,
			gameCode,
			seasonYear
		};
	}

	/**
	 * @description Resolves season public ID for a given season year.
	 * @param {string} year
	 * @returns {Promise<string>}
	 */
	async resolveSeasonPublicId(year) {
		const targetYear = String(year);
		if (this.seasonMap.has(targetYear)) {
			return this.seasonMap.get(targetYear);
		}

		try {
			const res = await fetch(`${this.baseUrl}/competitions/${this.korisliigaCompId}/seasons`);
			if (res.ok) {
				const json = await res.json();
				const matched = (json.seasons || []).find(s =>
					s.season_start_year === targetYear ||
					s.season_year === targetYear ||
					(s.season_name && s.season_name.startsWith(targetYear))
				);
				if (matched?.season_public_id) {
					this.seasonMap.set(targetYear, matched.season_public_id);
					return matched.season_public_id;
				}
			}
		} catch (e) {
			// ignore
		}

		const fallback = '58fcc57d-4f15-5d0a-bf6d-4d498ea5312c'; // 2025-2026 default
		this.seasonMap.set(targetYear, fallback);
		return fallback;
	}

	/**
	 * @description Fetches Finnish Korisliiga raw play-by-play data using multi-tier retrieval.
	 * Checks local disk cache first, then queries Pena API match details. Period totals are
	 * returned as summary-only data; they cannot support event, actor, or lineup analysis.
	 *
	 * @param {string} gameId - Game identifier
	 * @param {string|number} [seasonYear='2024'] - Season year
	 * @returns {Promise<Object>} Raw play-by-play payload
	 */
	async fetchKorisliigaPbp(gameId, seasonYear = '2024') {
		const { competitionId, gameCode, seasonYear: year } = this.parseGameId(gameId, seasonYear);
		const targetFolder = String(year).startsWith('F') ? year.substring(1) : year;
		const cachePath = path.resolve(`data/raw/europe/pbp/korisliiga/${targetFolder}/${gameId}.json`);

		// 1. Check local disk cache
		try {
			const cached = await fs.readFile(cachePath, 'utf-8');
			const parsed = JSON.parse(cached);
			if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
				const actions = parsed.actions || parsed.events || parsed.data?.pbp || parsed.pbp;
				const ineligibleSource = ['period_scores', 'mock', 'unavailable'].includes(parsed.source);
				if (!ineligibleSource && Array.isArray(actions) && actions.length > 0) {
					return parsed;
				}
			}
		} catch (e) {
			// Cache miss or invalid JSON, proceed
		}

		let payload = null;

		if (!this.bypassNetwork && process.env.NODE_ENV !== 'test') {
			const seasonPublicId = await this.resolveSeasonPublicId(year);
			const gameUrl = `${this.baseUrl}/competitions/${this.korisliigaCompId}/seasons/${seasonPublicId}/games/${gameCode}`;

			try {
				const gameRes = await fetch(gameUrl);
				if (gameRes.ok) {
					const gData = await gameRes.json();
					const t1Name = gData.team_a_name_en || gData.team_a_name_fi || 'HOME';
					const t2Name = gData.team_b_name_en || gData.team_b_name_fi || 'AWAY';

					// Check period scores
					const periods = [1, 2, 3, 4].map((period) => ({
						period,
						home: gData[`team_a_period_${period}_score`],
						away: gData[`team_b_period_${period}_score`],
					}));
					for (const [period, index] of [[5, 1], [6, 2]]) {
						const home = gData[`team_a_overtime_${index}_score`];
						const away = gData[`team_b_overtime_${index}_score`];
						if (home !== null && home !== undefined || away !== null && away !== undefined) {
							periods.push({ period, home, away });
						}
					}
					const periodScores = periods.map((item) => ({
						period: item.period,
						home: item.home === null || item.home === undefined ? null : Number(item.home),
						away: item.away === null || item.away === undefined ? null : Number(item.away),
					}));
					const completePeriodScores = periodScores.length >= 4 && periodScores.every((item) =>
						Number.isInteger(item.home) && Number.isInteger(item.away) && item.home >= 0 && item.away >= 0
					);

					if (completePeriodScores) {
						payload = {
							gameId: String(gameId),
							competitionId,
							seasonYear: year,
							source: 'period_scores',
							periodScores,
							teams: { home: t1Name, away: t2Name },
						};
					}
				}
			} catch (err) {
				console.warn(`⚠️ [KorisliigaPbpHarvester] Game detail fetch failed for Korisliiga Game ${gameId}: ${err.message}`);
			}
		}

		// Missing event data is unavailable, not a license to generate mock player events.
		if (!payload && (process.env.NODE_ENV === 'test' || this.bypassNetwork)) {
			payload = {
				gameId: String(gameId),
				competitionId,
				seasonYear: year,
				source: 'unavailable',
				actions: [],
			};
		}

		// Fail-soft empty payload fallback
		if (!payload) {
			payload = {
				gameId: String(gameId),
				competitionId,
				seasonYear: year,
				source: 'unavailable',
				actions: []
			};
		}

		// Save payload to disk cache (only if non-empty)
		if (payload.actions?.length > 0 || payload.data?.pbp?.length > 0) {
			try {
				await fs.mkdir(path.dirname(cachePath), { recursive: true });
				await fs.writeFile(cachePath, JSON.stringify(payload, null, 2), 'utf8');
			} catch (e) {
				// Ignore write errors
			}
		}

		return payload;
	}
}

export default KorisliigaPbpHarvester;
