import path from 'path';

/**
 * @file dataPath.mjs
 * @description Resolves a path inside the pipeline data root.
 *
 * The data root defaults to `<cwd>/data` and holds `raw/`, `transformed/` and `SQL/`.
 * `BASKETBALL_DATA_ROOT` overrides it. Tests and scratch rebuilds set that variable so
 * they read and write their own tree: a test-mode run otherwise deletes the canonical
 * league databases in its setup hook and then seeds them with provider mock payloads
 * (observed as three identical EuroCup 2024 games scoring 85-80).
 */

/**
 * @description Builds an absolute path under the active data root.
 * @param {...string} segments - Path segments below the data root (e.g. 'raw', 'europe', '2024')
 * @returns {string} Absolute path inside the data root
 */
export function dataPath(...segments) {
	const root = process.env.BASKETBALL_DATA_ROOT
		? path.resolve(process.env.BASKETBALL_DATA_ROOT)
		: path.resolve('data');
	return path.join(root, ...segments);
}

/**
 * @description Reports whether the active data root is an isolated test/scratch root.
 * @returns {boolean} True when `BASKETBALL_DATA_ROOT` is set
 */
export function isIsolatedDataRoot() {
	return Boolean(process.env.BASKETBALL_DATA_ROOT);
}
