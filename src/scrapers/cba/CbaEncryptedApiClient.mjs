import { createDecipheriv } from 'node:crypto';
import { HTTPClient } from '#utils';

const CBA_RESPONSE_KEY = 'uVayqL4ONKjFbVzQ';

/** Decode the AES-128-ECB JSON envelope used by the official CBA APIs. */
export function decryptCbaApiResponse(ciphertext) {
	if (typeof ciphertext !== 'string' || ciphertext.length === 0) {
		throw new TypeError('CBA encrypted response must be a non-empty base64 string');
	}
	const decipher = createDecipheriv('aes-128-ecb', Buffer.from(CBA_RESPONSE_KEY, 'utf8'), null);
	const plaintext = Buffer.concat([
		decipher.update(Buffer.from(ciphertext, 'base64')),
		decipher.final(),
	]).toString('utf8');
	return JSON.parse(plaintext);
}

/** Decode only encrypted text responses; object responses are useful for mocked clients. */
export function decodeCbaApiResponse(payload) {
	return typeof payload === 'string' ? decryptCbaApiResponse(payload) : payload;
}

/** HTTP client for CBA APIs that encrypt their JSON response body. */
export class CbaEncryptedApiClient extends HTTPClient {
	async request(endpoint, options = {}, retries = 3, delay = 1000) {
		const payload = await super.request(endpoint, options, retries, delay);
		try {
			return decodeCbaApiResponse(payload);
		} catch (error) {
			throw new Error(`Unable to decode CBA API response from ${endpoint}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

export default CbaEncryptedApiClient;
