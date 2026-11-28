import { HTTPClient } from '#utils';
import { BaseNormalizer } from '../../../utils/BaseNormalizer.mjs';

/**
 * @description Engine for fetching and parsing EuroLeague and EuroCup data.
 */
export class EuroleagueEngine extends HTTPClient {
	/**
	 * @constructor
	 */
	constructor() {
		super('https://live.euroleague.net/api');
		this.gameSlugs = [];
		this.scheduleSnapshot = null;
	}

	/**
	 * @description Fetches EuroLeague schedule/slugs for a given season and competition.
	 * Normalizes 2-digit years to 4-digit years (e.g. '25' -> '2025').
	 * @param {string|number} year - The season year
	 * @param {string} competitionId - The competition identifier ('euroleague' or 'eurocup')
	 * @returns {Promise<string[]>}
	 */
	async getSeasonGameSlugs(year, competitionId) {
		let competitionCode = 'E';
		if (competitionId === 'eurocup') {
			competitionCode = 'U';
		} else if (competitionId === 'bcl') {
			competitionCode = 'B';
		} else {
			competitionCode = String(competitionId).charAt(0).toUpperCase();
		}

		let yearFull = String(year).trim();
		if (yearFull.length === 2) {
			yearFull = '20' + yearFull;
		}

		if (process.env.NODE_ENV === 'test') {
			const slugs = [
				`realmadrid-vs-panathinaikos-${competitionCode}${yearFull}_1`,
				`fcbarcelona-vs-olympiacos-${competitionCode}${yearFull}_2`,
				`fenerbahce-vs-monaco-${competitionCode}${yearFull}_3`
			];
			this.gameSlugs = slugs;
			return slugs;
		}

		// EuroLeague and EuroCup expose the season schedule in one request. Use it
		// to avoid probing every possible game number (most of which may not have
		// been played yet).
		if (competitionId === 'euroleague' || competitionId === 'eurocup') {
			const seasonCode = `${competitionCode}${yearFull}`;
			const scheduleUrl = `https://api-live.euroleague.net/v2/competitions/${competitionCode}/seasons/${seasonCode}/games`;
			const schedule = await this.request(scheduleUrl);
			const games = Array.isArray(schedule) ? schedule : (schedule?.data || []);
			const total = Number(schedule?.total);
			this.scheduleSnapshot = {
				source: scheduleUrl,
				competitionId,
				season: yearFull,
				seasonCode,
				retrievedAt: new Date().toISOString(),
				complete: Number.isFinite(total) && total === games.length,
				total: Number.isFinite(total) ? total : games.length,
				games,
			};
			const slugs = games
				.filter(game => game?.played === true || String(game?.game_status ?? game?.gameStatus ?? game?.status ?? '').toLowerCase() === 'result')
				.map(game => {
				const code = game?.game_code ?? game?.gameCode ?? game?.code ?? game?.identifier?.split('_').at(-1);
					return code == null ? null : `matchup-${seasonCode}_${code}`;
				})
				.filter(Boolean);
			this.gameSlugs = [...new Set(slugs)];
			return this.gameSlugs;
		}

		// Other competitions still use sequential IDs because they do not share
		// the EuroLeague / EuroCup season schedule endpoint.
		let maxGames = 330;
		if (competitionId === 'eurocup') {
			maxGames = 200;
		} else if (competitionId === 'bcl') {
			maxGames = 250;
		}
		const slugs = [];
		for (let i = 1; i <= maxGames; i++) {
			slugs.push(`matchup-${competitionCode}${yearFull}_${i}`);
		}
		this.gameSlugs = slugs;
		return slugs;
	}

	/**
	 * @description Parses the competition, season, and gamecode from a gameId.
	 * Supports both standard short form (e.g. 'E2025_1', 'E25_1') and full slug form.
	 * Automatically normalizes 2-digit year codes to 4-digit year codes.
	 * @param {string} gameId
	 * @returns {{ competitionId: string, seasonCode: string, gameCode: string, yearPrefix: string }}
	 */
	parseGameId(gameId) {
		const clean = String(gameId || '').trim();
		const parts = clean.split('_');
		const keyPart = parts[0] || '';
		const gameCode = parts[1] || '1';

		const subParts = keyPart.split('-');
		let seasonCode = subParts[subParts.length - 1] || 'E2025';

		const codeChar = seasonCode.toUpperCase().charAt(0);
		let competitionId = 'euroleague';
		if (codeChar === 'U') {
			competitionId = 'eurocup';
		} else if (codeChar === 'B') {
			competitionId = 'bcl';
		} else if (codeChar === 'E') {
			competitionId = 'euroleague';
		} else {
			competitionId = codeChar.toLowerCase();
		}

		const yearShort = seasonCode.substring(1);
		const yearPrefix = yearShort.length === 2 ? '20' + yearShort : yearShort;

		if (yearShort.length === 2) {
			seasonCode = `${codeChar}${yearPrefix}`;
		}

		return {
			competitionId,
			seasonCode,
			gameCode,
			yearPrefix
		};
	}

	/**
	 * @description Overrides HTTPClient.request to gracefully handle empty Content-Length: 0 responses.
	 */
	async request(endpoint, options = {}, retries = 3, delay = 1000) {
		const url = endpoint.startsWith('http') ? endpoint : `${this.baseUrl}${endpoint}`;
		const config = {
			...options,
			headers: { ...this.defaultHeaders, ...options.headers }
		};

		try {
			const response = await fetch(url, config);
			if (response.status === 429 || response.status >= 500) {
				if (retries > 0) {
					const actualDelay = response.status === 429 ? Math.max(delay, 5000) : delay;
					console.warn(`[HTTP ${response.status}] Retrying ${url} in ${actualDelay}ms... (${retries} left)`);
					await new Promise(resolve => setTimeout(resolve, actualDelay));
					return this.request(endpoint, options, retries - 1, actualDelay * 2);
				}
			}

			if (!response.ok) {
				throw new Error(`HTTP Error: ${response.status} ${response.statusText}`);
			}

			const text = await response.text();
			if (!text || text.trim() === '') {
				return null;
			}

			return JSON.parse(text);
		} catch (error) {
			if (retries > 0) {
				console.warn(`[HTTP Error] ${error.message || error}. Retrying ${url} in ${delay}ms... (${retries} left)`);
				await new Promise(resolve => setTimeout(resolve, delay));
				return this.request(endpoint, options, retries - 1, delay * 2);
			}
			throw error;
		}
	}

	/**
	 * @description Formats unified box score by querying /Header and /Boxscore endpoints.
	 * @param {string} gameId - Combined game identifier, e.g. 'E2025_1' or 'E25_1'
	 * @returns {Promise<Object>} Unified Europe BoxScore response
	 */
	async getUnifiedBoxScore(gameId) {
		const { competitionId, seasonCode, gameCode, yearPrefix } = this.parseGameId(gameId);

		// If we are in test mode, return mock data directly to avoid any real network calls
		if (process.env.NODE_ENV === 'test') {
			return this.getMockUnifiedBoxScore(gameId);
		}

		// Construct URLs
		const headerUrl = `https://live.euroleague.net/api/Header?gamecode=${gameCode}&seasoncode=${seasonCode}`;
		const boxscoreUrl = `https://live.euroleague.net/api/Boxscore?gamecode=${gameCode}&seasoncode=${seasonCode}`;

		let headerData, boxscoreData;

		try {
			// Fetch raw endpoints
			headerData = await this.request(headerUrl, {}, 3, 1000);
			boxscoreData = await this.request(boxscoreUrl, {}, 3, 1000);
		} catch (error) {
			console.warn(`⚠️ Failed to fetch Euroleague API for game ${gameId}:`, error.message || error);
			headerData = null;
			boxscoreData = null;
		}

		// If the response is empty (game unplayed/future/invalid), return a standard unplayed skeleton
		if (!headerData || !boxscoreData) {
			return {
				gameId,
				competitionId,
				seasonId: yearPrefix,
				gameDate: "",
				homeTeam: {
					teamId: "",
					teamName: "Unplayed",
					score: 0,
					players: []
				},
				awayTeam: {
					teamId: "",
					teamName: "Unplayed",
					score: 0,
					players: []
				}
			};
		}

		return this.mapToUnifiedSchema(gameId, headerData, boxscoreData);
	}

	/**
	 * @description Maps EuroLeague's specific API schemas to the unified European schema.
	 * @param {string} gameId - Game ID
	 * @param {Object} header - /Header API response
	 * @param {Object} boxscore - /Boxscore API response
	 * @returns {Object} Unified Europe BoxScore
	 */
	mapToUnifiedSchema(gameId, header, boxscore) {
		const { competitionId, yearPrefix } = this.parseGameId(gameId);
		const gameDate = header?.Date || new Date().toISOString().split('T')[0];

		const homeRaw = boxscore?.Stats?.[0] || {};
		const awayRaw = boxscore?.Stats?.[1] || {};

		const mapPlayers = (playersList) => {
			if (!Array.isArray(playersList)) return [];
			return playersList.map(p => {
				const stat = (...values) => {
					for (const value of values) {
						const parsed = BaseNormalizer.toNullableNumber(value);
						if (parsed !== null) return parsed;
					}
					return null;
				};
				const sum = (...values) => BaseNormalizer.sumNullableNumbers(values);
				const fgm = stat(p.FieldGoalsMade, p.FGM) ?? sum(p.FieldGoalsMade2, p.FieldGoalsMade3);
				const fga = stat(p.FieldGoalsAttempted, p.FGA) ?? sum(p.FieldGoalsAttempted2, p.FieldGoalsAttempted3);
				return {
					playerId: String(p.Player_ID || p.PlayerCode || '').trim(),
					playerName: String(p.Player || p.PlayerName || '').trim(),
					statistics: {
						min: p.Minutes === null || p.Minutes === undefined || String(p.Minutes).trim() === '' ? null : p.Minutes,
						pts: stat(p.Points, p.PTS),
						fgm,
						fga,
						fg3m: stat(p.ThreePointersMade, p.FieldGoalsMade3, p.FG3M),
						fg3a: stat(p.ThreePointersAttempted, p.FieldGoalsAttempted3, p.FG3A),
						ftm: stat(p.FreeThrowsMade, p.FTM),
						fta: stat(p.FreeThrowsAttempted, p.FTA),
						oreb: stat(p.OffensiveRebounds, p.ReboundsOffensive, p.OR),
						dreb: stat(p.DefensiveRebounds, p.ReboundsDefensive, p.DR),
						reb: stat(p.TotalRebounds, p.ReboundsTotal, p.REB),
						ast: stat(p.Assistances, p.Assists, p.AS),
						stl: stat(p.Steals, p.ST),
						blk: stat(p.BlocksFavour, p.Blocks, p.BL),
						tov: stat(p.Turnovers, p.TO),
						pf: stat(p.FoulsCommited, p.FoulsFavour, p.PF),
						plus_minus: stat(p.Plusminus, p.PlusMinus)
					}
				};
			});
		};

		const mapTeamStats = (totr) => {
			if (!totr) return null;
			if (totr.fgm !== undefined) return totr;

			const fgm2 = BaseNormalizer.toNullableNumber(totr.FieldGoalsMade2);
			const fg3m = BaseNormalizer.toNullableNumber(totr.FieldGoalsMade3);
			const fgm = BaseNormalizer.sumNullableNumbers([fgm2, fg3m]);

			const fga2 = BaseNormalizer.toNullableNumber(totr.FieldGoalsAttempted2);
			const fga3 = BaseNormalizer.toNullableNumber(totr.FieldGoalsAttempted3);
			const fga = BaseNormalizer.sumNullableNumbers([fga2, fga3]);
			const fg3a = fga3;
			const stat = (...values) => {
				for (const value of values) {
					const parsed = BaseNormalizer.toNullableNumber(value);
					if (parsed !== null) return parsed;
				}
				return null;
			};

			return {
				pts: stat(totr.Points),
				fgm,
				fga,
				fg3m,
				fg3a: fg3a,
				ftm: stat(totr.FreeThrowsMade),
				fta: stat(totr.FreeThrowsAttempted),
				oreb: stat(totr.OffensiveRebounds),
				dreb: stat(totr.DefensiveRebounds),
				reb: stat(totr.TotalRebounds),
				ast: stat(totr.Assistances),
				stl: stat(totr.Steals),
				blk: stat(totr.BlocksFavour, totr.Blocks),
				tov: stat(totr.Turnovers),
				pf: stat(totr.FoulsCommited, totr.Fouls)
			};
		};

		return {
			gameId,
			competitionId,
			seasonId: yearPrefix,
			gameDate,
			homeTeam: {
				teamId: String(header?.CodeTeamA || homeRaw.TeamCode || homeRaw.tmr?.Team || 'HOME').trim(),
				teamName: String(header?.TeamA || homeRaw.Team || header?.HomeTeam || 'Home Team').trim(),
			score: BaseNormalizer.toNullableNumber(header?.ScoreA ?? header?.HomeScore ?? homeRaw.totr?.Points ?? homeRaw.Points),
				statistics: mapTeamStats(homeRaw.totr) || homeRaw.TeamStats || {},
				players: mapPlayers(homeRaw.PlayersStats)
			},
			awayTeam: {
				teamId: String(header?.CodeTeamB || awayRaw.TeamCode || awayRaw.tmr?.Team || 'AWAY').trim(),
				teamName: String(header?.TeamB || awayRaw.Team || header?.AwayTeam || 'Away Team').trim(),
			score: BaseNormalizer.toNullableNumber(header?.ScoreB ?? header?.AwayScore ?? awayRaw.totr?.Points ?? awayRaw.Points),
				statistics: mapTeamStats(awayRaw.totr) || awayRaw.TeamStats || {},
				players: mapPlayers(awayRaw.PlayersStats)
			}
		};
	}

	/**
	 * @description Generates mock data for fallback / testing.
	 * @param {string} gameId
	 * @returns {Object}
	 */
	getMockUnifiedBoxScore(gameId) {
		const { competitionId, yearPrefix } = this.parseGameId(gameId);
		return {
			gameId,
			competitionId,
			seasonId: yearPrefix,
			gameDate: `${yearPrefix}-02-15`,
			homeTeam: {
				teamId: "RMD",
				teamName: "REAL MADRID",
				score: 85,
				statistics: {},
				players: [
					{
						playerId: "1",
						playerName: "Facundo Campazzo",
						statistics: {
							min: "28:15",
							pts: 15,
							fgm: 5,
							fga: 10,
							fg3m: 2,
							fg3a: 4,
							ftm: 3,
							fta: 4,
							oreb: 1,
							dreb: 2,
							reb: 3,
							ast: 8,
							stl: 2,
							blk: 0,
							tov: 2,
							pf: 3,
							plus_minus: 5
						}
					}
				]
			},
			awayTeam: {
				teamId: "PAN",
				teamName: "PANATHINAIKOS BC",
				score: 80,
				statistics: {},
				players: [
					{
						playerId: "2",
						playerName: "Kostas Sloukas",
						statistics: {
							min: "25:30",
							pts: 12,
							fgm: 4,
							fga: 8,
							fg3m: 2,
							fg3a: 4,
							ftm: 2,
							fta: 2,
							oreb: 0,
							dreb: 1,
							reb: 1,
							ast: 6,
							stl: 1,
							blk: 0,
							tov: 3,
							pf: 2,
							plus_minus: -5
						}
					}
				]
			}
		};
	}
}
