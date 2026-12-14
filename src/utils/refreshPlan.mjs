/**
 * @file refreshPlan.mjs
 * @description Builds the ordered refresh plan for one league-season.
 *
 * The order is not cosmetic. A box reload purges and rewrites `team_game_stats`, and because the
 * box transform does not write `provider_metrics`, that purge deletes the provider-native series
 * (observed as 674 → 0 on an NBA refresh). Play-by-play is loaded last because it is the most
 * expensive and the least tolerant of a half-refreshed catalog. Running the steps out of order
 * therefore loses data even though every individual step succeeds.
 */

import { getProviderNativeSource } from './providerNativeSources.mjs';
import { isPbpSupported } from './pbp_support.mjs';

/** Canonical step order: anything else is a bug, not a preference. */
export const REFRESH_ORDER = Object.freeze(['box', 'provider', 'pbp']);

/** Leagues whose box transform writes provider metrics from the same payload, so a box reload
 * restores the series instead of deleting it. */
const PROVIDER_WRITTEN_BY_BOX = Object.freeze(new Set(['bleague']));

/** Leagues whose provider series is captured from a separate API after the box load. */
const PROVIDER_CAPTURED_SEPARATELY = Object.freeze(new Set(['nba', 'wnba']));

/**
 * @description Builds the ordered refresh steps for one league-season.
 * @param {Object} options - Plan options.
 * @param {string} options.league - League code as passed to `--league` (e.g. 'europe', 'cba').
 * @param {string|number} options.season - Season year.
 * @param {string} [options.competitions] - European competition list (e.g. 'euroleague').
 * @param {string} [options.since] - `YYYY-MM-DD` window start; only games from here can change.
 * @param {string} [options.published] - Published-context file naming the games the API
 *   already serves as final, which a run without local state must not download again.
 * @returns {{league: string, season: string, steps: Object[]}} The plan, including skipped steps
 *   with the reason they were skipped, so a caller can see what a league cannot refresh.
 * @throws {Error} When the league or season is missing.
 */
export function buildRefreshPlan({ league, season, competitions, since, published }) {
	const key = String(league || '').toLowerCase().trim();
	if (!key) throw new Error('A refresh plan needs a league');
	if (season === undefined || season === null || String(season).trim() === '') {
		throw new Error(`A refresh plan needs a season for ${key}`);
	}
	const target = String(season).trim();
	const competitionArgs = competitions ? [`--competitions=${competitions}`] : [];
	// A window keeps the run proportional to the games that can still change; both steps read
	// the same window, so the PBP pass cannot widen it.
	const windowArgs = since ? [`--since=${since}`] : [];
	const publishedArgs = published ? [`--published=${published}`] : [];
	const providerSource = getProviderNativeSource(key);
	const pbpSupported = isPbpSupported(key);

	const providerStep = (() => {
		const base = {
			id: 'provider',
			order: REFRESH_ORDER.indexOf('provider') + 1,
			commands: [],
			required: false,
		};
		if (PROVIDER_CAPTURED_SEPARATELY.has(key)) {
			return {
				...base,
				skipped: false,
				commands: [[
					'node',
					'scripts/capture_provider_native_ratings.mjs',
					`--league=${key}`,
					`--season=${target}`,
					...windowArgs,
					'--capture',
					'--write',
					'--timeout=45000',
					'--concurrency=2',
					'--delay=300',
				]],
				reason: 'The box reload drops provider_metrics; recapture the series before PBP.',
			};
		}
		if (PROVIDER_WRITTEN_BY_BOX.has(key)) {
			return {
				...base,
				skipped: true,
				reason: 'The box transform writes provider_metrics from the same payload, so the box step restores it.',
			};
		}
		if (!providerSource) {
			return {
				...base,
				skipped: true,
				reason: 'This league publishes no provider-native rating series, so there is nothing to recapture.',
			};
		}
		return { ...base, skipped: true, reason: `No capture adapter is registered for ${key}.` };
	})();

	const steps = [
		{
			id: 'box',
			order: REFRESH_ORDER.indexOf('box') + 1,
			skipped: false,
			required: true,
			commands: [[
				'node',
				'run.js',
				`--league=${key}`,
				...competitionArgs,
				...windowArgs,
				...publishedArgs,
				`--years=${target}`,
				'--strict=true',
				'--step=extract,transform,load',
			]],
			reason: 'Box first: it rewrites the team rows every later step depends on.',
		},
		providerStep,
		{
			id: 'pbp',
			order: REFRESH_ORDER.indexOf('pbp') + 1,
			skipped: !pbpSupported,
			required: false,
			commands: pbpSupported
				? [[
					'node',
					'run.js',
					`--league=${key}`,
					...competitionArgs,
					...windowArgs,
					...publishedArgs,
					`--years=${target}`,
					'--strict=true',
					'--type=pbp',
					'--step=extract,transform,load',
				]]
				: [],
			reason: pbpSupported
				? 'Play-by-play last: most expensive and least tolerant of a half-refreshed catalog.'
				: 'This league has no play-by-play pipeline.',
		},
	];
	return { league: key, season: target, steps };
}

/**
 * @description Asserts that a plan runs its executed steps in the canonical order.
 * @param {{steps: Object[]}} plan - Plan from :func:`buildRefreshPlan`.
 * @returns {string[]} The executed step ids in order.
 * @throws {Error} When a step is out of order or missing.
 */
export function assertPlanOrder(plan) {
	const executed = plan.steps.filter((step) => !step.skipped).map((step) => step.id);
	const expected = REFRESH_ORDER.filter((id) => executed.includes(id));
	if (executed.length !== expected.length || executed.some((id, index) => id !== expected[index])) {
		throw new Error(`Refresh steps are out of order: ${executed.join(' -> ')}`);
	}
	if (!executed.includes('box')) throw new Error('A refresh plan must include the box step');
	return executed;
}
