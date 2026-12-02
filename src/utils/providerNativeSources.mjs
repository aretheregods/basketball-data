import path from 'node:path';
import { normalizeAdvancedBoxScore, PROVIDER_NATIVE_SOURCE } from './providerNativeRatings.mjs';

/**
 * @description Registry of leagues that publish a provider-native team rating series.
 *
 * The boundary is deliberate: game selection, resume-from-capture, storage and reporting are shared
 * mechanics, because every league plays the same sport and needs the same evidence. What differs by
 * league and country — the host, the required headers, the season-type label, the endpoint path and
 * the payload vocabulary — lives only in a registered adapter. A league with no registered source is
 * reported as unsupported instead of being silently skipped or fetched with another league's rules.
 * @typedef {Object} ProviderNativeSource
 * @property {string} code - League code used by `--league=`.
 * @property {string} host - Provider origin.
 * @property {string} referer - Referer/origin header the provider requires.
 * @property {string} databasePath - Absolute path of that league's staging database.
 * @property {string} source - Endpoint path recorded on every stored record.
 * @property {(gameId: string) => string} buildCaptureUrl - Absolute capture URL for one game.
 * @property {(payload: unknown) => ReturnType<typeof normalizeAdvancedBoxScore>} normalizePayload -
 *   Payload reader for this provider's schema.
 */

/** @type {Map<string, ProviderNativeSource>} */
const registry = new Map();

/**
 * @description Registers one league's provider source.
 * @param {ProviderNativeSource} source - Source definition.
 * @returns {ProviderNativeSource} The frozen registered source.
 * @throws {TypeError} When the definition is incomplete.
 * @throws {Error} When the code is already registered, so two providers can never shadow each other.
 */
export function registerProviderNativeSource(source) {
	if (!source || typeof source.code !== 'string' || source.code === '') {
		throw new TypeError('A provider-native source needs a non-empty code');
	}
	if (typeof source.buildCaptureUrl !== 'function' || typeof source.normalizePayload !== 'function') {
		throw new TypeError(`Provider-native source ${source.code} needs buildCaptureUrl and normalizePayload`);
	}
	if (registry.has(source.code)) {
		throw new Error(`Provider-native source already registered: ${source.code}`);
	}
	const frozen = Object.freeze({ ...source });
	registry.set(source.code, frozen);
	return frozen;
}

/**
 * @description Looks up one league's registered provider source.
 * @param {string} code - League code.
 * @returns {ProviderNativeSource | null} Source, or null when the league publishes no such series.
 */
export function getProviderNativeSource(code) {
	return registry.get(code) ?? null;
}

/**
 * @description Lists the leagues that currently have a capture source.
 * @returns {string[]} Sorted league codes.
 */
export function listProviderNativeSources() {
	return [...registry.keys()].sort();
}

/**
 * @description Builds a source for a host that serves the stats `boxscoreadvancedv3` payload.
 * The NBA and WNBA hosts publish the same schema, so they share this factory; a league with a
 * different payload supplies its own `normalizePayload` (or registers a bespoke source).
 * @param {Object} options - Source options.
 * @param {string} options.code - League code.
 * @param {string} options.host - Provider origin.
 * @param {string} options.referer - Referer the provider requires.
 * @param {string} options.databasePath - That league's staging database.
 * @param {string} [options.seasonType] - Provider season type label.
 * @param {(payload: unknown) => ReturnType<typeof normalizeAdvancedBoxScore>} [options.normalizePayload] - Payload reader.
 * @returns {ProviderNativeSource} Source definition.
 */
export function createStatsBoxScoreSource({
	code,
	host,
	referer,
	databasePath,
	seasonType = 'Regular Season',
	normalizePayload = normalizeAdvancedBoxScore,
}) {
	return {
		code,
		host,
		referer,
		databasePath,
		source: PROVIDER_NATIVE_SOURCE,
		normalizePayload,
		buildCaptureUrl(gameId) {
			const url = new URL(`${host}/stats/boxscoreadvancedv3`);
			url.search = new URLSearchParams({ GameID: gameId, LeagueID: '00', Season: '', SeasonType: seasonType }).toString();
			return url.toString();
		},
	};
}

const root = path.resolve(import.meta.dirname, '../..');
registerProviderNativeSource(createStatsBoxScoreSource({
	code: 'nba', host: 'https://stats.nba.com', referer: 'https://www.nba.com/',
	databasePath: path.join(root, 'data/SQL/NBA.sqlite'),
}));
registerProviderNativeSource(createStatsBoxScoreSource({
	code: 'wnba', host: 'https://stats.wnba.com', referer: 'https://www.wnba.com/',
	databasePath: path.join(root, 'data/SQL/WNBA.sqlite'),
}));
