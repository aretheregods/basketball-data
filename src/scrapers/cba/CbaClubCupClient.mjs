import { createDecipheriv } from 'node:crypto';
import { HTTPClient, validateSchema } from '#utils';

/** @description Official CBA Club Cup API host. @type {string} */
export const CBA_CLUB_CUP_API_BASE = 'https://club-cup-server.cbaleague.com/api';
/** @description AES key used by the official Club Cup website response wrapper. @type {string} */
const CLUB_CUP_RESPONSE_KEY = 'uVayqL4ONKjFbVzQ';

/**
 * @description Decodes a response encrypted by the official Club Cup website.
 * @param {string} ciphertext - Base64 encoded AES-128-ECB response
 * @returns {any} Parsed JSON response
 * @throws {Error} When the response cannot be decrypted or parsed
 */
export function decryptClubCupResponse(ciphertext) {
	const decipher = createDecipheriv('aes-128-ecb', Buffer.from(CLUB_CUP_RESPONSE_KEY, 'utf8'), null);
	const plainText = Buffer.concat([
		decipher.update(Buffer.from(ciphertext, 'base64')),
		decipher.final()
	]).toString('utf8');
	return JSON.parse(plainText);
}

/**
 * @description Resolves a response schema for a Club Cup API endpoint.
 * @param {string} endpoint - API path with optional query string
 * @returns {string|null} Relative schema path, or null for an endpoint without a schema
 */
function getResponseSchema(endpoint) {
	const pathname = endpoint.split('?')[0];
	if (pathname === '/schedules/month') return 'cba/club_cup_schedule_month.json';
	if (pathname === '/schedules/day') return 'cba/club_cup_schedule_day.json';
	if (pathname === '/player-match-datas/data-count') return 'cba/club_cup_boxscore_api.json';
	if (pathname === '/schedule-eventses/filterPage') return 'cba/club_cup_pbp_api.json';
	if (pathname === '/player-match-datas/schedule-other-data') return 'cba/club_cup_roster_api.json';
	if (/^\/schedules\/getPlayersByScheduleId\/\d+$/.test(pathname)) return 'cba/club_cup_roster_api.json';
	return null;
}

/**
 * @class CbaClubCupClient
 * @description HTTP client for the separate, encrypted CBA Club Cup API.
 */
export class CbaClubCupClient extends HTTPClient {
	/** @description Creates an encrypted-response Club Cup API client. @constructor */
	constructor() {
		super(CBA_CLUB_CUP_API_BASE, { isEncrypt: 'encrypt', 'content-type': 'application/json' });
	}

	/**
	 * @description Requests and decrypts one response from the Club Cup API.
	 * @param {string} endpoint - API path or absolute URL
	 * @param {Object} [options={}] - Fetch options
	 * @param {number} [retries=3] - Number of retries
	 * @param {number} [delay=1000] - Retry delay in milliseconds
	 * @returns {Promise<any>} Parsed API response
	 * @throws {Error} When the request or response decoding fails
	 */
	async request(endpoint, options = {}, retries = 3, delay = 1000) {
		const payload = await super.request(endpoint, options, retries, delay);
		let decoded = payload;
		if (typeof payload === 'string') {
		try {
			decoded = decryptClubCupResponse(payload);
		} catch (error) {
			throw new Error(`Unable to decode CBA Club Cup API response: ${error.message}`);
		}
		}
		const schema = getResponseSchema(endpoint);
		if (schema) validateSchema(schema, decoded);
		return decoded;
	}
}

export default CbaClubCupClient;
