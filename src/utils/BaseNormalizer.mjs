/**
 * @description BaseNormalizer utility class for cleaning strings, normalizing names, and calculating advanced basketball statistics.
 */
export class BaseNormalizer {
	/**
	 * Convert a provider count/rate without turning missing values into zero.
	 * Zero remains a valid observed value; blank, null, undefined, and non-numeric inputs stay unavailable.
	 * @param {unknown} value - Provider value
	 * @returns {number|null} Finite numeric value or null when unavailable
	 */
	static toNullableNumber(value) {
		if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return null;
		const number = Number(value);
		return Number.isFinite(number) ? number : null;
	}

	/**
	 * Sum provider values only when every input is present and finite. An empty or
	 * incomplete collection is unknown, while observed zeroes remain valid.
	 * @param {unknown[]} values - Values contributing to the aggregate
	 * @returns {number|null} Complete sum, or null when any input is unavailable
	 */
	static sumNullableNumbers(values) {
		if (values.length === 0) return null;
		const numbers = values.map(value => BaseNormalizer.toNullableNumber(value));
		if (numbers.some(value => value === null)) return null;
		return /** @type {number[]} */ (numbers).reduce((sum, value) => sum + value, 0);
	}

	/**
	 * Calculate a ratio only when the numerator and positive denominator are known.
	 * @param {unknown} numerator - Observed numerator
	 * @param {unknown} denominator - Observed denominator
	 * @param {number} [digits=3] - Decimal places in the returned rate
	 * @returns {number|null} Rounded rate, or null when inputs are unavailable
	 */
	static calculateNullableRate(numerator, denominator, digits = 3) {
		const knownNumerator = BaseNormalizer.toNullableNumber(numerator);
		const knownDenominator = BaseNormalizer.toNullableNumber(denominator);
		if (knownNumerator === null || knownDenominator === null || knownDenominator <= 0) return null;
		return Number((knownNumerator / knownDenominator).toFixed(digits));
	}

	/** @param {unknown} value - Provider value @returns {number|null} */
	toNullableNumber(value) {
		return BaseNormalizer.toNullableNumber(value);
	}

	/**
	 * @description Cleans a string by trimming leading/trailing whitespace and collapsing multiple spaces.
	 * @param {any} str - The value to clean
	 * @returns {string} The cleaned string
	 */
	static cleanString(str) {
		if (typeof str !== 'string') {
			return '';
		}
		return str.trim().replace(/\s+/g, ' ');
	}

	/**
	 * @description Cleans a string by trimming leading/trailing whitespace and collapsing multiple spaces.
	 * @param {any} str - The value to clean
	 * @returns {string} The cleaned string
	 */
	cleanString(str) {
		return BaseNormalizer.cleanString(str);
	}

	/**
	 * @description Transliterates Cyrillic and Greek characters to their Latin/ASCII equivalents.
	 * @param {string} text - The input text to transliterate
	 * @returns {string} The transliterated text
	 */
	static transliterate(text) {
		if (typeof text !== 'string') {
			return '';
		}
		const translitMap = {
			// Greek uppercase
			'Α': 'A', 'Β': 'V', 'Γ': 'G', 'Δ': 'D', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'I', 'Θ': 'Th',
			'Ι': 'I', 'Κ': 'K', 'Λ': 'L', 'Μ': 'M', 'Ν': 'N', 'Ξ': 'X', 'Ο': 'O', 'Π': 'P',
			'Ρ': 'R', 'Σ': 'S', 'Τ': 'T', 'Υ': 'Y', 'Φ': 'F', 'Χ': 'Ch', 'Ψ': 'Ps', 'Ω': 'O',
			// Greek lowercase
			'α': 'a', 'β': 'v', 'γ': 'g', 'δ': 'd', 'ε': 'e', 'ζ': 'z', 'η': 'i', 'θ': 'th',
			'ι': 'i', 'κ': 'k', 'λ': 'l', 'μ': 'm', 'ν': 'n', 'ξ': 'x', 'ο': 'o', 'π': 'p',
			'ρ': 'r', 'σ': 's', 'ς': 's', 'τ': 't', 'υ': 'y', 'φ': 'f', 'χ': 'ch', 'ψ': 'ps', 'ω': 'o',
			// Greek accented uppercase
			'Ά': 'A', 'Έ': 'E', 'Ή': 'I', 'Ί': 'I', 'Ό': 'O', 'Ύ': 'Y', 'Ώ': 'O', 'Ϊ': 'I', 'Ϋ': 'Y',
			// Greek accented lowercase
			'ά': 'a', 'έ': 'e', 'ή': 'i', 'ί': 'i', 'ό': 'o', 'ύ': 'y', 'ώ': 'o', 'ϊ': 'i', 'ϋ': 'y', 'ΐ': 'i', 'ΰ': 'y',

			// Cyrillic uppercase
			'А': 'A', 'Б': 'B', 'В': 'V', 'Г': 'G', 'Д': 'D', 'Е': 'E', 'Ё': 'Yo', 'Ж': 'Zh', 'З': 'Z',
			'И': 'I', 'Й': 'Y', 'К': 'K', 'Л': 'L', 'М': 'M', 'Н': 'N', 'О': 'O', 'П': 'P', 'Р': 'R',
			'С': 'S', 'Т': 'T', 'У': 'U', 'Ф': 'F', 'Х': 'Kh', 'Ц': 'Ts', 'Ч': 'Ch', 'Ш': 'Sh',
			'Щ': 'Shch', 'Ъ': '', 'Ы': 'Y', 'Ь': '', 'Э': 'E', 'Ю': 'Yu', 'Я': 'Ya',
			// Cyrillic lowercase
			'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'yo', 'ж': 'zh', 'з': 'z',
			'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r',
			'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'kh', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'shch',
			'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya',

			// Other Slavic Cyrillic (Serbian, Macedonian, Ukrainian, etc.)
			'Ђ': 'Dj', 'Ѓ': 'G', 'Є': 'Ye', 'Ѕ': 'Dz', 'І': 'I', 'Ї': 'Yi', 'Ј': 'J', 'Љ': 'Lj', 'Њ': 'Nj', 'Ћ': 'C', 'Ќ': 'K', 'Ў': 'W', 'Џ': 'Dz',
			'ђ': 'dj', 'ѓ': 'g', 'є': 'ye', 'ѕ': 'dz', 'і': 'i', 'ї': 'yi', 'ј': 'j', 'љ': 'lj', 'њ': 'nj', 'ћ': 'c', 'ќ': 'k', 'ў': 'w', 'џ': 'dz',
			'Ґ': 'G', 'ґ': 'g'
		};

		return text.split('').map(char => translitMap[char] ?? char).join('');
	}

	/**
	 * @description Normalizes a person's name by transliterating, removing accents, diacritics, and formatting.
	 * @param {any} name - The name to normalize
	 * @returns {string} The normalized name without accents
	 */
	static normalizeName(name) {
		if (typeof name !== 'string') {
			return '';
		}
		const transliterated = this.transliterate(name);
		const cleaned = this.cleanString(transliterated);
		return cleaned
			.normalize('NFD')
			.replace(/[\u0300-\u036f]/g, '');
	}

	/**
	 * @description Normalizes a person's name by removing accents, diacritics, and formatting.
	 * @param {any} name - The name to normalize
	 * @returns {string} The normalized name without accents
	 */
	normalizeName(name) {
		return BaseNormalizer.normalizeName(name);
	}

	/**
	 * @description Calculates True Shooting Percentage (TS%).
	 * Formula: PTS / (2 * (FGA + 0.44 * FTA))
	 * @param {number} pts - Points scored
	 * @param {number} fga - Field goal attempts
	 * @param {number} fta - Free throw attempts
	 * @returns {number|null} The TS% as a decimal, or null when unavailable
	 */
	static calculateTSPct(pts, fga, fta) {
		if (![pts, fga, fta].every(value => Number.isFinite(value))) return null;
		const denominator = 2 * (fga + 0.44 * fta);
		if (denominator <= 0) return null;
		return parseFloat((pts / denominator).toFixed(4));
	}

	/**
	 * @description Calculates True Shooting Percentage (TS%).
	 * @param {number} pts - Points scored
	 * @param {number} fga - Field goal attempts
	 * @param {number} fta - Free throw attempts
	 * @returns {number|null} The TS% as a decimal, or null when unavailable
	 */
	calculateTSPct(pts, fga, fta) {
		return BaseNormalizer.calculateTSPct(pts, fga, fta);
	}

	/**
	 * @description Calculates Effective Field Goal Percentage (eFG%).
	 * Formula: (FGM + 0.5 * FG3M) / FGA
	 * @param {number} fgm - Field goals made
	 * @param {number} fg3m - Three-point field goals made
	 * @param {number} fga - Field goal attempts
	 * @returns {number|null} The eFG% as a decimal, or null when unavailable
	 */
	static calculateEFGPct(fgm, fg3m, fga) {
		if (![fgm, fg3m, fga].every(value => Number.isFinite(value)) || fga <= 0) return null;
		return parseFloat(((fgm + 0.5 * fg3m) / fga).toFixed(4));
	}

	/**
	 * @description Calculates Effective Field Goal Percentage (eFG%).
	 * @param {number} fgm - Field goals made
	 * @param {number} fg3m - Three-point field goals made
	 * @param {number} fga - Field goal attempts
	 * @returns {number|null} The eFG% as a decimal, or null when unavailable
	 */
	calculateEFGPct(fgm, fg3m, fga) {
		return BaseNormalizer.calculateEFGPct(fgm, fg3m, fga);
	}

	/**
	 * @description Calculates Game Score (GmSC).
	 * Formula: PTS + 0.4 * FGM - 0.7 * FGA - 0.4 * (FTA - FTM) + 0.7 * OREB + 0.3 * DREB + STL + 0.7 * AST + 0.7 * BLK - 0.4 * PF - TO
	 * @param {number} pts - Points
	 * @param {number} fgm - Field goals made
	 * @param {number} fga - Field goal attempts
	 * @param {number} fta - Free throw attempts
	 * @param {number} ftm - Free throws made
	 * @param {number} oreb - Offensive rebounds
	 * @param {number} dreb - Defensive rebounds
	 * @param {number} stl - Steals
	 * @param {number} ast - Assists
	 * @param {number} blk - Blocks
	 * @param {number} pf - Personal fouls
	 * @param {number} to - Turnovers
	 * @returns {number} The Game Score, rounded to 1 decimal place
	 */
	static calculateGameScore(pts, fgm, fga, fta, ftm, oreb, dreb, stl, ast, blk, pf, to) {
		if (![pts, fgm, fga, fta, ftm, oreb, dreb, stl, ast, blk, pf, to].every(value => Number.isFinite(value))) return null;
		const score = pts +
			0.4 * fgm -
			0.7 * fga -
			0.4 * (fta - ftm) +
			0.7 * oreb +
			0.3 * dreb +
			stl +
			0.7 * ast +
			0.7 * blk -
			0.4 * pf -
			to;
		return parseFloat(score.toFixed(1));
	}

	/**
	 * @description Calculates Game Score (GmSC).
	 * @param {number} pts - Points
	 * @param {number} fgm - Field goals made
	 * @param {number} fga - Field goal attempts
	 * @param {number} fta - Free throw attempts
	 * @param {number} ftm - Free throws made
	 * @param {number} oreb - Offensive rebounds
	 * @param {number} dreb - Defensive rebounds
	 * @param {number} stl - Steals
	 * @param {number} ast - Assists
	 * @param {number} blk - Blocks
	 * @param {number} pf - Personal fouls
	 * @param {number} to - Turnovers
	 * @returns {number} The Game Score, rounded to 1 decimal place
	 */
	calculateGameScore(pts, fgm, fga, fta, ftm, oreb, dreb, stl, ast, blk, pf, to) {
		return BaseNormalizer.calculateGameScore(pts, fgm, fga, fta, ftm, oreb, dreb, stl, ast, blk, pf, to);
	}

	/**
	 * @description Parses ISO-8601 duration strings or traditional MM:SS strings into a floating-point number representing minutes.
	 * @param {any} minStr - The minutes value to parse
	 * @returns {number} The parsed minutes as a float rounded to 1 decimal place
	 */
	static parseMinutesToFloat(minStr) {
		if (minStr === null || minStr === undefined || minStr === '') {
			return 0.0;
		}
		if (typeof minStr === 'number') {
			return Math.round(minStr * 10) / 10;
		}
		const cleaned = String(minStr).trim();
		if (cleaned === '') {
			return 0.0;
		}

		// Handle ISO-8601 duration, e.g. "PT36M12.00S", "PT10M", "PT1H20M5S"
		if (cleaned.startsWith('PT')) {
			const hoursMatch = cleaned.match(/(\d+)H/);
			const minutesMatch = cleaned.match(/(\d+)M/);
			const secondsMatch = cleaned.match(/(\d+(?:\.\d+)?)S/);

			const hours = hoursMatch ? parseInt(hoursMatch[1], 10) : 0;
			const minutes = minutesMatch ? parseInt(minutesMatch[1], 10) : 0;
			const seconds = secondsMatch ? parseFloat(secondsMatch[1]) : 0.0;

			const totalMinutes = (hours * 60) + minutes + (seconds / 60);
			return Math.round(totalMinutes * 10) / 10;
		}

		// Handle traditional MM:SS, e.g. "36:12" or "05:03"
		if (cleaned.includes(':')) {
			const parts = cleaned.split(':');
			const minutes = parseInt(parts[0], 10) || 0;
			const seconds = parseFloat(parts[1]) || 0;
			const totalMinutes = minutes + (seconds / 60);
			return Math.round(totalMinutes * 10) / 10;
		}

		// Handle simple number string, e.g. "36"
		const parsed = parseFloat(cleaned);
		if (isNaN(parsed)) {
			return 0.0;
		}
		return Math.round(parsed * 10) / 10;
	}

	/**
	 * @description Parses ISO-8601 duration strings or MM:SS values into minutes without rounding away exposure seconds.
	 * @param {any} minStr - The minutes value to parse
	 * @returns {number} The parsed minutes, retaining second-level precision
	 */
	static parseMinutesToExactFloat(minStr) {
		if (minStr === null || minStr === undefined || minStr === '') return 0;
		if (typeof minStr === 'number') return Number.isFinite(minStr) ? minStr : 0;
		const cleaned = String(minStr).trim();
		if (!cleaned) return 0;
		if (cleaned.startsWith('PT')) {
			const hours = Number(cleaned.match(/(\d+)H/)?.[1] ?? 0);
			const minutes = Number(cleaned.match(/(\d+)M/)?.[1] ?? 0);
			const seconds = Number(cleaned.match(/(\d+(?:\.\d+)?)S/)?.[1] ?? 0);
			return (hours * 60) + minutes + (seconds / 60);
		}
		if (cleaned.includes(':')) {
			const [minutePart, secondPart] = cleaned.split(':');
			const minutes = Number(minutePart);
			const seconds = Number(secondPart);
			return Number.isFinite(minutes) && Number.isFinite(seconds) ? minutes + (seconds / 60) : 0;
		}
		const parsed = Number(cleaned);
		return Number.isFinite(parsed) ? parsed : 0;
	}

	/**
	 * @description Parses ISO-8601 duration strings or traditional MM:SS strings into a floating-point number representing minutes.
	 * @param {any} minStr - The minutes value to parse
	 * @returns {number} The parsed minutes as a float rounded to 1 decimal place
	 */
	parseMinutesToFloat(minStr) {
		return BaseNormalizer.parseMinutesToFloat(minStr);
	}

	/**
	 * @description Checks if a raw game JSON payload represents an unplayed/future game.
	 * @param {Object} raw - The raw game JSON object
	 * @param {string} [leagueKey] - The lowercase league key
	 * @returns {boolean} True if the game is unplayed or scheduled in the future, false otherwise
	 */
	static isGameUnplayed(raw, leagueKey) {
		if (!raw) return true;

		// Explicit unplayed flags
		if (raw.is_unplayed === 1 || raw.is_unplayed === true || raw.status === 'SCHEDULED') {
			return true;
		}

		// Check for unplayed skeleton names
		if (raw.homeTeam && String(raw.homeTeam.teamName).toLowerCase() === 'unplayed') {
			return true;
		}
		if (raw.awayTeam && String(raw.awayTeam.teamName).toLowerCase() === 'unplayed') {
			return true;
		}

		// Stats API resultSets (WNBA-style)
		if (Array.isArray(raw.resultSets)) {
			// Check preserved gameStatus
			if (raw.gameStatus === 1) {
				return true;
			}

			const playerStatsSet = raw.resultSets.find(s => s.name === 'PlayerStats');
			if (!playerStatsSet || !Array.isArray(playerStatsSet.rowSet) || playerStatsSet.rowSet.length === 0) {
				return true;
			}

			return false;
		}

		// Next.js / Nested JSON format (NBA-style, Mexico, Canada, Puerto Rico, Europe)
		const homeTeam = raw.homeTeam;
		const awayTeam = raw.awayTeam;

		if (homeTeam && awayTeam) {
			// If teams have non-empty player rosters or recorded scores, the game has been played
			const hasPlayers = (Array.isArray(homeTeam.players) && homeTeam.players.length > 0) ||
				(Array.isArray(awayTeam.players) && awayTeam.players.length > 0);
			if (hasPlayers) {
				return false;
			}

			// Empty players roster represents future game (only if arrays are explicitly present)
			if (Array.isArray(homeTeam.players) && homeTeam.players.length === 0 &&
				Array.isArray(awayTeam.players) && awayTeam.players.length === 0) {
				return true;
			}

			if (raw.gameStatus === 1) {
				return true;
			}

			if (raw.gameTimeUTC || raw.gameDate || raw.gameDateUTC) {
				const gameDate = new Date(raw.gameTimeUTC || raw.gameDate || raw.gameDateUTC);
				if (!isNaN(gameDate.getTime()) && gameDate > new Date()) {
					return true;
				}
			}
		}

		return false;
	}

	/**
	 * @description Checks if a raw game JSON payload represents an unplayed/future game.
	 * @param {Object} raw - The raw game JSON object
	 * @param {string} [leagueKey] - The lowercase league key
	 * @returns {boolean} True if the game is unplayed or scheduled in the future, false otherwise
	 */
	isGameUnplayed(raw, leagueKey) {
		return BaseNormalizer.isGameUnplayed(raw, leagueKey);
	}
}
