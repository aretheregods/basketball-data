import fs from 'node:fs/promises';
import path from 'node:path';
import { HTTPClient } from '#utils';

/**
 * @description Harvester for EuroLeague and EuroCup Play-by-Play and Points API endpoints.
 */
export class EuroleaguePbpHarvester extends HTTPClient {
	/**
	 * @constructor
	 * @param {Object} [options={}] - Options
	 */
	constructor(options = {}) {
		super('https://live.euroleague.net/api', {
			'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
			'accept': 'application/json, text/plain, */*'
		});
		this.bypassNetwork = options.bypassNetwork || false;
	}

	/**
	 * @description Parses competition season code and game code from a gameId slug or string.
	 * Automatically normalizes 2-digit years (e.g. E25 -> E2025).
	 * @param {string} gameId - e.g. 'E2024_1', 'E25_1', 'U2024_15', or 'realmadrid-vs-panathinaikos-E2024_1'
	 * @returns {{ competition: string, seasonCode: string, gameCode: string }}
	 */
	parseGameId(gameId) {
		const clean = String(gameId || '').trim();
		const parts = clean.split('_');
		const keyPart = parts[0] || '';
		const gameCode = parts[1] || '1';

		const subParts = keyPart.split('-');
		let seasonCode = subParts[subParts.length - 1] || 'E2024';

		const codeChar = seasonCode.toUpperCase().charAt(0);
		let competition = 'euroleague';
		if (codeChar === 'U') {
			competition = 'eurocup';
		} else if (codeChar === 'B') {
			competition = 'bcl';
		}

		// Normalize 2-digit years to full 4-digit season codes (e.g. E25 -> E2025)
		const yearDigits = seasonCode.substring(1);
		if (yearDigits.length === 2) {
			seasonCode = `${codeChar}20${yearDigits}`;
		}

		return {
			competition,
			seasonCode,
			gameCode
		};
	}

	/**
	 * @description Fetches EuroLeague / EuroCup raw play-by-play, points and box-score data.
	 * Checks raw cache first, falling back to live HTTP API or test mock payload.
	 *
	 * The box score is fetched with the play-by-play because it is the only place the
	 * provider declares the starting five (`IsStarter`). Without it the on-court five has
	 * to be inferred from whichever players appear first, and a starter who is replaced
	 * before touching the ball is never on court in the reconstructed lineup.
	 *
	 * @param {string} gameId - Game identifier (slug or code)
	 * @param {string|number} year - Season year
	 * @returns {Promise<Object|null>} - Raw payload object containing pbp, points and box
	 */
	async fetchEuroleaguePbp(gameId, year) {
		const { competition, seasonCode, gameCode } = this.parseGameId(gameId);

		const competitionFolder = competition === 'eurocup' ? 'eurocup' : (competition === 'bcl' ? 'bcl' : 'euroleague');
		const cachePath = path.resolve(`data/raw/europe/pbp/${competitionFolder}/${year}/${gameId}.json`);

		try {
			const cached = await fs.readFile(cachePath, 'utf-8');
			const parsed = JSON.parse(cached);
			if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
				// A capture written before the box score joined the payload cannot seed a
				// starting five, so it is an incomplete capture and is refetched rather
				// than silently reusing the previous inference.
				if (parsed.box || this.bypassNetwork || process.env.NODE_ENV === 'test') {
					return parsed;
				}
			}
		} catch (e) {
			// Cache miss, proceed
		}

		const pbpUrl = `https://live.euroleague.net/api/PlaybyPlay?gamecode=${gameCode}&seasoncode=${seasonCode}`;
		const pointsUrl = `https://live.euroleague.net/api/Points?gamecode=${gameCode}&seasoncode=${seasonCode}`;
		const boxUrl = `https://live.euroleague.net/api/Boxscore?gamecode=${gameCode}&seasoncode=${seasonCode}`;

		let pbpData = null;
		let pointsData = null;
		let boxData = null;

		if (!this.bypassNetwork && process.env.NODE_ENV !== 'test') {
			try {
				const [pbpRes, pointsRes] = await Promise.all([
					this.request(pbpUrl, {}, 0, 2000),
					this.request(pointsUrl, {}, 0, 2000)
				]);

				pbpData = pbpRes;
				pointsData = pointsRes;
			} catch (err) {
				console.warn(`⚠️ [EuroleaguePbpHarvester] Failed fetching Game ${gameId} (${seasonCode}): ${err.message}`);
				return null;
			}

			for (let attempt = 1; attempt <= 3 && !boxData; attempt += 1) {
				try {
					boxData = await this.request(boxUrl, {}, 0, 2000);
				} catch (err) {
					// The provider rate-limits bursts, and the box score is a separate request
					// after the play-by-play. A missing box score withholds the lineup stints,
					// so it is retried with a backoff rather than accepted at once.
					console.warn(`⚠️ [EuroleaguePbpHarvester] Box score attempt ${attempt} failed for ${gameId} (${seasonCode}): ${err.message}`);
					if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
				}
			}
		}

		// Use mock payload in test environments or when bypassNetwork is explicitly set
		if (!pbpData && (process.env.NODE_ENV === 'test' || this.bypassNetwork)) {
			pbpData = {
				TeamA: 'RMD',
				CodeTeamA: 'RMD',
				TeamB: 'PAN',
				CodeTeamB: 'PAN',
				Rows: [
					{
						NUMBEROFPLAY: 1,
						PERIOD: 1,
						MINUTE: 1,
						MARKERTIME: "09:45",
						PLAYTYPE: "2FGM",
						TYPE: "Layup",
						TEAM: "RMD",
						PLAYER_ID: "P005432",
						PASSING_PLAYER_ID: "P001234",
						POINTS_A: 2,
						POINTS_B: 0,
						POINTS: 2,
						PLAYINFO: "Campazzo 2pt Layup made"
					},
					{
						NUMBEROFPLAY: 2,
						PERIOD: 1,
						MINUTE: 2,
						MARKERTIME: "09:30",
						PLAYTYPE: "SUB",
						TYPE: "IN",
						TEAM: "PAN",
						PLAYER_ID: "P009999",
						PASSING_PLAYER_ID: null,
						POINTS_A: 2,
						POINTS_B: 0,
						POINTS: 0,
						PLAYINFO: "Sloukas in"
					}
				]
			};
			pointsData = {
				Rows: [
					{
						NUM_ANOT: 1,
						COORD_X: 12.5,
						COORD_Y: 15.0,
						DISTANCE: 2.5
					}
				]
			};
			// The box score is the only declaration of the starting five, so the mock
			// payload has to carry it or the integration test would see no stints.
			boxData = {
				Stats: [
					{
						Team: 'REAL MADRID',
						PlayersStats: ['P005432', 'P010001', 'P010002', 'P010003', 'P010004']
							.map((playerId) => ({ Player_ID: `${playerId}          `, IsStarter: 1, Team: 'RMD' }))
					},
					{
						Team: 'PANATHINAIKOS',
						PlayersStats: ['P009999', 'P020001', 'P020002', 'P020003', 'P020004']
							.map((playerId) => ({ Player_ID: `${playerId}          `, IsStarter: 1, Team: 'PAN' }))
					}
				]
			};
		}

		if (!pbpData) return null;

		return { seasonCode, pbp: pbpData, points: pointsData, box: boxData };
	}
}
