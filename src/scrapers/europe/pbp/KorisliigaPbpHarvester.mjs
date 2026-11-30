import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { HTTPClient } from '#utils';
import { KorisliigaHarvester } from '../harvesters/KorisliigaHarvester.mjs';

/**
 * @description Extracts and validates the compressed Sportradar state for a fixture's PBP tab.
 * @param {string} tabLink
 * @param {string} fixtureId
 * @returns {string|null}
 */
export function extractKorisliigaWidgetStateToken(tabLink, fixtureId, expectedTab) {
	const token = String(tabLink || '').match(/~w=f~([A-Za-z0-9_-]+)/)?.[1];
	if (!token) return null;

	try {
		const state = JSON.parse(inflateSync(Buffer.from(token, 'base64url')).toString('utf8'));
		if (state.z !== expectedTab || String(state.f) !== String(fixtureId)) return null;
		return token;
	} catch {
		return null;
	}
}

export function extractKorisliigaPbpStateToken(tabLink, fixtureId) {
	return extractKorisliigaWidgetStateToken(tabLink, fixtureId, 'pbp');
}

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
		this.widgetBaseUrl = 'https://embed-api.eui.connect.sportradar.com/v1/embed/322/fixture_detail';
		this.korisliigaHarvester = new KorisliigaHarvester(this);
		this.seasonMap = new Map();
	}

	/**
	 * @description Loads the public fixture widget once, then follows each requested tab's own state.
	 * @param {string} fixtureId
	 * @param {string[]} tabNames
	 * @returns {Promise<Record<string, Object|null>>}
	 */
	async fetchWidgetTabs(fixtureId, tabNames) {
		const headers = {
			'accept': 'application/json, text/plain, */*',
			'origin': 'https://basket.fi',
			'referer': 'https://basket.fi/',
		};
		const fixtureUrl = new URL(this.widgetBaseUrl);
		fixtureUrl.searchParams.set('fixtureId', fixtureId);

		try {
			const fixtureResponse = await fetch(fixtureUrl, { headers });
			if (!fixtureResponse.ok) {
				console.warn(`⚠️ [KorisliigaPbpHarvester] Widget fixture request returned HTTP ${fixtureResponse.status} for ${fixtureId}.`);
				return Object.fromEntries(tabNames.map((tabName) => [tabName, null]));
			}
			const fixturePayload = await fixtureResponse.json();
			const tabs = fixturePayload.data?.tabs || [];
			const responses = await Promise.all(tabNames.map(async (tabName) => {
				const tab = tabs.find((item) => item.sub === tabName);
				const stateToken = extractKorisliigaWidgetStateToken(tab?.link, fixtureId, tabName);
				if (!stateToken) {
					console.warn(`⚠️ [KorisliigaPbpHarvester] Widget ${tabName} tab state was missing or invalid for ${fixtureId}.`);
					return [tabName, null];
				}
				try {
					const tabUrl = new URL(this.widgetBaseUrl);
					tabUrl.searchParams.set('fixtureId', fixtureId);
					tabUrl.searchParams.set('state', stateToken);
					const tabResponse = await fetch(tabUrl, { headers });
					if (!tabResponse.ok) {
						console.warn(`⚠️ [KorisliigaPbpHarvester] Widget ${tabName} request returned HTTP ${tabResponse.status} for ${fixtureId}.`);
						return [tabName, null];
					}
					const tabPayload = await tabResponse.json();
					const responseFixture = tabPayload.data?.banner?.fixture || tabPayload.data?.fixture;
					const responseFixtureId = responseFixture?.id || responseFixture?.fixtureId;
					if (String(responseFixtureId) !== String(fixtureId) || tabPayload.data?.sub !== tabName) {
						console.warn(`⚠️ [KorisliigaPbpHarvester] Widget ${tabName} response did not identify the requested fixture/tab ${fixtureId}.`);
						return [tabName, null];
					}
					if (tabName === 'pbp') {
						const periodData = tabPayload.data?.periodData;
						if (!Array.isArray(periodData) || !periodData.some((period) => Array.isArray(period.events) && period.events.length > 0)) return [tabName, null];
					} else if (tabName === 'statistics') {
						const base = tabPayload.data?.statistics?.data?.base;
						if (!base?.home?.persons || !base?.away?.persons) return [tabName, null];
					}
					return [tabName, tabPayload];
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					console.warn(`⚠️ [KorisliigaPbpHarvester] Widget ${tabName} request failed for ${fixtureId}: ${reason}`);
					return [tabName, null];
				}
			}));
			return Object.fromEntries(responses);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.warn(`⚠️ [KorisliigaPbpHarvester] Widget tab lookup failed for ${fixtureId}: ${reason}`);
			return Object.fromEntries(tabNames.map((tabName) => [tabName, null]));
		}
	}

	async fetchWidgetTab(fixtureId, tabName) {
		const tabs = await this.fetchWidgetTabs(fixtureId, [tabName]);
		return tabs[tabName] || null;
	}

	async fetchWidgetPbp(fixtureId) {
		return this.fetchWidgetTab(fixtureId, 'pbp');
	}

	async fetchWidgetStatistics(fixtureId) {
		return this.fetchWidgetTab(fixtureId, 'statistics');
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
	 * Checks the immutable event cache first, then queries Basket.fi and its official Sportradar widget.
	 * If the widget has no event feed, period totals remain summary-only data.
	 *
	 * @param {string} gameId - Game identifier
	 * @param {string|number} [seasonYear='2024'] - Season year
	 * @returns {Promise<Object>} Raw play-by-play payload
	 */
	async fetchKorisliigaPbp(gameId, seasonYear = '2024') {
		const { competitionId, gameCode, seasonYear: year } = this.parseGameId(gameId, seasonYear);
		const targetFolder = String(year).startsWith('F') ? year.substring(1) : year;
		const cachePath = path.resolve(`data/raw/europe/pbp/korisliiga/${targetFolder}/${gameId}.json`);
		const widgetCachePath = path.resolve(`data/raw/europe/pbp/korisliiga/${targetFolder}/${gameId}.sportradar_widget.json`);

		try {
			const cached = JSON.parse(await fs.readFile(widgetCachePath, 'utf-8'));
			if (cached?.source === 'sportradar_widget_pbp' && cached.providerResponse?.data?.periodData?.some((period) => period.events?.length > 0)) {
				const providerStatistics = cached.providerStatistics || (cached.providerFixtureId
					? await this.fetchWidgetStatistics(cached.providerFixtureId)
					: null);
				return providerStatistics === cached.providerStatistics ? cached : { ...cached, providerStatistics };
			}
		} catch {
			// No event cache yet.
		}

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
					const fixtureId = String(gData.game_canonical_id || '').match(/^sr:game:(.+)$/)?.[1];

					if (fixtureId) {
						const widgetTabs = await this.fetchWidgetTabs(fixtureId, ['pbp', 'statistics']);
						const providerResponse = widgetTabs.pbp;
						const providerStatistics = widgetTabs.statistics;
						if (providerResponse) {
							payload = {
								gameId: String(gameId),
								competitionId,
								seasonYear: year,
								source: 'sportradar_widget_pbp',
								providerFixtureId: fixtureId,
								providerResponse,
								providerStatistics,
							};
						}
					}

					// Keep the PENA period summary as a fallback when the widget does not provide events.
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

					if (!payload && completePeriodScores) {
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
		if (payload.source === 'sportradar_widget_pbp') {
			try {
				await fs.mkdir(path.dirname(widgetCachePath), { recursive: true });
				await fs.writeFile(widgetCachePath, JSON.stringify(payload, null, 2), { encoding: 'utf8', flag: 'wx' });
			} catch {
				// Keep raw event capture immutable; an existing capture is never overwritten.
			}
		} else if (payload.actions?.length > 0 || payload.data?.pbp?.length > 0) {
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
