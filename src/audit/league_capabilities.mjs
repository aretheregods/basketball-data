/**
 * @file league_capabilities.mjs
 * @description Frozen capability contract for the nine supported leagues.
 *
 * The readiness audit answers "what does the catalog contain right now". This module answers the
 * different, slower question: "what is this league allowed to claim, and what would have to be
 * true for that to change". Keeping the two apart means a data refresh cannot silently upgrade a
 * league's promise — a contract violation is reported and must be resolved by editing the
 * contract on purpose.
 *
 * Fields
 * ------
 * - `modelRatingSource`: the rating series a shipped model uses. Box-derived everywhere today;
 *   no provider block has passed the predeclared promotion rule.
 * - `providerSeries`: the state of the provider-native rating series for this league.
 * - `validation`: whether the chronological held-out harness has a two-season window it can run.
 * - `playByPlayDepth`: how much completed play-by-play the league actually carries.
 */

/** Provider-series states. */
export const PROVIDER_STATES = Object.freeze([
	'promoted',
	'measured-not-promoted',
	'not-published',
	'capture-blocked',
]);

/** Validation states. */
export const VALIDATION_STATES = Object.freeze(['measured', 'blocked-no-prior-season']);

/** Play-by-play depth states. */
export const PBP_DEPTHS = Object.freeze(['full', 'partial', 'none']);

/**
 * The contract. Every entry is a deliberate decision recorded after measurement, not a guess:
 * the `reason` names the evidence, and `docs/current-project-checkpoint.md` carries the detail.
 */
export const LEAGUE_CAPABILITY_CONTRACT = Object.freeze([
	{
		league: 'nba',
		modelRatingSource: 'box-derived',
		providerSeries: 'measured-not-promoted',
		validation: 'measured',
		playByPlayDepth: 'full',
		reason: 'Two completed seasons plus three-season PBP. Provider window gained +0.0077 log loss but stays outside the model until it clears the promotion rule with margin.',
	},
	{
		league: 'wnba',
		modelRatingSource: 'box-derived',
		providerSeries: 'capture-blocked',
		validation: 'measured',
		playByPlayDepth: 'partial',
		reason: 'Two completed box seasons. stats.wnba.com aborts the provider and PBP feeds, so provider rows and 2025 PBP are missing; the HTML fallback is too slow to backfill.',
	},
	{
		league: 'euroleague',
		modelRatingSource: 'box-derived',
		providerSeries: 'not-published',
		validation: 'measured',
		playByPlayDepth: 'partial',
		reason: 'Two completed box seasons after the 2025 backfill (402 finals). EuroLeague publishes no provider rating series, so the comparison is baseline-only.',
	},
	{
		league: 'eurocup',
		modelRatingSource: 'box-derived',
		providerSeries: 'not-published',
		validation: 'measured',
		playByPlayDepth: 'partial',
		reason: 'Two completed box seasons after the 2025 backfill (195 finals). No provider series; the held-out season currently loses to the naive floor.',
	},
	{
		league: 'bnxt',
		modelRatingSource: 'box-derived',
		providerSeries: 'not-published',
		validation: 'measured',
		playByPlayDepth: 'partial',
		reason: 'Three completed box seasons (2025, 2026, 2027 in progress) after the 2025 backfill. No provider series; play-by-play covers a small share of finals, so possession work stays limited.',
	},
	{
		league: 'korisliiga',
		modelRatingSource: 'box-derived',
		providerSeries: 'not-published',
		validation: 'measured',
		playByPlayDepth: 'partial',
		reason: 'Two completed box seasons after the 2025 backfill (235 finals); the 2025 play-by-play backfill recovered 236 event games. No provider series.',
	},
	{
		league: 'bleague',
		modelRatingSource: 'box-derived',
		providerSeries: 'measured-not-promoted',
		validation: 'measured',
		playByPlayDepth: 'partial',
		reason: 'Two seasons carry provider rows, but the provider block lost 0.0030 log loss and did not replicate the NBA result. The 2025 play-by-play backfill added a full event season on top of the 2026 sample.',
	},
	{
		league: 'cba',
		modelRatingSource: 'box-derived',
		providerSeries: 'not-published',
		validation: 'measured',
		playByPlayDepth: 'partial',
		reason: 'Two completed box seasons after the 2025 backfill (453 league finals after Club Cup events are excluded). No provider series; the 2025 Club Cup feed needed a schema enum fix before it could be harvested.',
	},
	{
		league: 'nbl',
		modelRatingSource: 'box-derived',
		providerSeries: 'not-published',
		validation: 'measured',
		playByPlayDepth: 'partial',
		reason: 'Six box seasons make this the deepest backtest. No provider series; the box baseline must beat the naive floor before it is trusted (it has not).',
	},
]);

/**
 * @description Checks live readiness measurements against the frozen contract.
 *
 * Only claims the contract makes are checked, so a league gaining data is not a violation — it
 * is a decision waiting to be taken. A violation means the contract claims more than the catalog
 * can support, which is the direction that would mislead a user.
 *
 * @param {Object[]} contract - Contract entries.
 * @param {Object[]} measurements - Output of `summarizeAllLeagues()`.
 * @returns {{league: string, violation: string}[]} Violations; empty when the contract holds.
 */
export function verifyContract(contract, measurements) {
	const byLeague = new Map(measurements.map((entry) => [entry.league, entry]));
	const violations = [];
	for (const claim of contract) {
		const measured = byLeague.get(claim.league);
		if (!measured) {
			violations.push({ league: claim.league, violation: 'no readiness measurement for a contracted league' });
			continue;
		}
		if (measured.emptyCatalog) {
			if (claim.validation === 'measured' || claim.playByPlayDepth !== 'none') {
				violations.push({
					league: claim.league,
					violation: `contract claims ${claim.validation} validation and ${claim.playByPlayDepth} play-by-play, but the catalog is empty`,
				});
			}
			continue;
		}
		if (claim.validation === 'measured' && measured.usableSeasons < 2) {
			violations.push({
				league: claim.league,
				violation: `contract claims a measured two-season validation, but only ${measured.usableSeasons} usable season(s) exist`,
			});
		}
		if (claim.providerSeries === 'promoted' && measured.provider.seasonsWithMetrics < 2) {
			violations.push({
				league: claim.league,
				violation: `contract claims a promoted provider series, but only ${measured.provider.seasonsWithMetrics} season(s) carry provider rows`,
			});
		}
		if (claim.playByPlayDepth === 'full' && !measured.readiness.playByPlay) {
			violations.push({
				league: claim.league,
				violation: 'contract claims full play-by-play, but fewer than 95% of completed games carry events',
			});
		}
	}
	return violations;
}

/**
 * @description Merges the contract with the current measurements into one report payload.
 * @param {Object[]} contract - Contract entries.
 * @param {Object[]} measurements - Output of `summarizeAllLeagues()`.
 * @param {string} today - ISO date for the artifact header.
 * @returns {Object} JSON-serializable capability report.
 */
export function buildCapabilityReport(contract, measurements, today) {
	const byLeague = new Map(measurements.map((entry) => [entry.league, entry]));
	const violations = verifyContract(contract, measurements);
	return {
		auditVersion: 'league-capability-contract-v1',
		generatedAt: new Date().toISOString(),
		today,
		interpretation:
			'The contract is the promise; the measurements are the catalog. A violation means the promise exceeds the data and must be fixed before the league is presented as analysis-ready.',
		leagues: contract.map((claim) => {
			const measured = byLeague.get(claim.league) ?? {};
			return {
				...claim,
				measured: {
					usableSeasons: measured.usableSeasons ?? 0,
					finalGames: measured.finalGames ?? 0,
					providerSeasonsWithMetrics: measured.provider?.seasonsWithMetrics ?? 0,
					playByPlayFinals: measured.playByPlay?.finalGamesWithEvents ?? 0,
					emptyCatalog: measured.emptyCatalog ?? true,
				},
			};
		}),
		violations,
		contractHolds: violations.length === 0,
	};
}
