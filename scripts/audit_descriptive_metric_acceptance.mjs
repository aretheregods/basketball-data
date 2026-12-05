#!/usr/bin/env node
/**
 * Gate A — descriptive metric input and formula acceptance audit.
 *
 * Emits a metric-by-metric matrix covering, for every descriptive metric in the
 * analysis contract:
 *   - formula and formula/version owner (shared analysis package vs unspecified)
 *   - required player/team/opponent fields and the denominator
 *   - the minute/game-length convention the metric depends on
 *   - eligible-row coverage per league (nine normalized databases)
 *   - provider comparison count and absolute error where the provider publishes
 *     the field, explicitly marked `not_published` where it does not
 *   - null/zero policy and the exclusions that keep a row out of the metric
 *
 * Two independent checks keep the matrix from being self-referential:
 *   1. `formulaSelfCheck` replays the frozen `player-box-rates-v1` fixture that
 *      the shared analysis package asserts in its own unit test, through this
 *      audit's formula functions. A mismatch invalidates the matrix.
 *   2. `reboundDenominatorCoherence` re-pools player-level rebound rates and
 *      compares them to the accepted team Four Factors ORB% for the same
 *      team-game, so rebound-rate denominators are tied to an already accepted
 *      definition instead of only to their own implementation.
 *
 * This audit validates descriptive box rates only. It says nothing about lineup
 * impact, possession ownership, RAPM/xRAPM eligibility, or predictive lift.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { resolveTeamGameMinutes } from '../src/utils/teamMinutes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PROVIDER_DIRECTORY = path.join(ROOT, 'data/raw/bleague/pbp/2026');
const DEFAULT_SQL_DIRECTORY = path.join(ROOT, 'data/SQL');

const DATABASES = Object.freeze({
	NBA: 'NBA.sqlite', WNBA: 'WNBA.sqlite', EUROLEAGUE: 'EUROLEAGUE.sqlite', EUROCUP: 'EUROCUP.sqlite',
	BNXT: 'BNXT.sqlite', KORISLIIGA: 'KORISLIIGA.sqlite', BLEAGUE: 'BLEAGUE.sqlite', CBA: 'CBA.sqlite', NBL: 'NBL.sqlite',
});

/** Formula/version owners. A metric with no owner is not implemented. */
export const FORMULA_VERSIONS = Object.freeze({
	boxRates: 'player-box-rates-v2',
	boxRateRoll: 'player-box-rate-roll-v2',
	usage: 'player-usage-estimate-v1',
	fic40: 'player-fic40-v1',
	fourFactors: 'team-four-factors-v1',
	teamRatings: 'team-box-ratings-v1 (box_estimate_v1 possessions)',
	opponentFic40: 'opponent-roster-mean-fic40-v1',
	thresholds: 'player-threshold-counts-v1 (unspecified)',
});

/**
 * `status` describes what evidence exists, not whether the number looks right:
 *   provider_parity      — the provider publishes the field and every compared value matches
 *   provider_comparator_mismatch — the provider publishes the field, the audit compares, and
 *                          the box estimate does not reproduce it (a measured disagreement)
 *   box_derived_only     — implemented and spec-conformant, but no provider comparator exists
 *   specified_not_implemented — catalogued formula with no accepted implementation
 *   unavailable_source   — the normalized scope has no field that can supply it
 */
export const DESCRIPTIVE_METRICS = Object.freeze([
	{
		key: 'playerFic40', label: 'FIC40', apiField: 'derivedAnalysis.fic40.value',
		formulaVersion: FORMULA_VERSIONS.fic40,
		formula: '40 * (PTS + REB + AST + STL + BLK - (FGA - FGM) - (FTA - FTM) - TOV) / MIN',
		scale: 'points_per_40_minutes', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['pts', 'reb', 'ast', 'stl', 'blk', 'fga', 'fgm', 'fta', 'ftm', 'tov', 'min'],
		requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'player minutes',
		minuteConvention: 'per-40-minute index; the minutes term is the player row, so overtime changes the value only through minutes actually played',
		nullPolicy: 'null when any of the ten counts or player minutes is missing/invalid, or minutes are zero; DNP/inactive is resolved before the counts',
		exclusions: ['non-player summary rows', 'DNP and inactive rows', 'zero-minute rows', 'rows with a missing or malformed count'],
	},
	{
		key: 'trueShootingPercentage', label: 'TS%', apiField: 'boxRates.values.trueShootingPercentage',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'PTS / (2 * (FGA + 0.44 * FTA))',
		scale: 'fraction_0_to_1', providerField: 'TS', status: 'provider_parity',
		requiredPlayerFields: ['pts', 'fga', 'fta'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: '2 * (player FGA + 0.44 * player FTA)',
		minuteConvention: 'none — per-attempt rate, game length cancels',
		nullPolicy: 'null when any input is missing or the denominator is non-positive; the provider emits 0 for zero-attempt rows and is never compared to it',
		exclusions: ['non-player summary rows', 'rows with a missing FTA or PTS', 'rows with zero FGA and FTA'],
	},
	{
		key: 'effectiveFieldGoalPercentage', label: 'eFG%', apiField: 'boxRates.values.effectiveFieldGoalPercentage',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: '(FGM + 0.5 * 3PM) / FGA',
		scale: 'fraction_0_to_1', providerField: 'EFG', status: 'provider_parity',
		requiredPlayerFields: ['fgm', 'fg3m', 'fga'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'player FGA',
		minuteConvention: 'none — per-attempt rate, game length cancels',
		nullPolicy: 'null when a required count is missing or FGA is non-positive',
		exclusions: ['non-player summary rows', 'rows with zero FGA'],
	},
	{
		key: 'freeThrowsPerFieldGoalAttempt', label: 'FT/FGA', apiField: 'boxRates.values.freeThrowsPerFieldGoalAttempt',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'FTA / FGA',
		scale: 'count_ratio', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['fta', 'fga'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'player FGA',
		minuteConvention: 'none — per-attempt rate, game length cancels',
		nullPolicy: 'null when FTA or FGA is missing, or FGA is non-positive',
		exclusions: ['non-player summary rows', 'rows with zero FGA'],
	},
	{
		key: 'assistsPerTurnover', label: 'AST/TO', apiField: 'boxRates.values.assistsPerTurnover',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'AST / TOV',
		scale: 'count_ratio', providerField: 'AST_TO', status: 'provider_parity',
		requiredPlayerFields: ['ast', 'tov'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'player TOV',
		minuteConvention: 'none — per-turnover ratio, game length cancels',
		nullPolicy: 'null when TOV is zero or any input is missing; the contract does not report an infinite or a provider zero here, so zero-turnover rows are a knowing null-versus-zero divergence',
		exclusions: ['non-player summary rows', 'zero-turnover rows (ratio undefined, not zero)'],
	},
	{
		key: 'stealsPerTurnover', label: 'STL/TO', apiField: 'boxRates.values.stealsPerTurnover',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'STL / TOV',
		scale: 'count_ratio', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['stl', 'tov'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'player TOV',
		minuteConvention: 'none — per-turnover ratio, game length cancels',
		nullPolicy: 'null when TOV is zero or any input is missing; no infinity is published',
		exclusions: ['non-player summary rows', 'zero-turnover rows'],
	},
	{
		key: 'handsOnBuckets', label: 'HOB', apiField: 'boxRates.values.handsOnBuckets',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: '(player FGM + player AST) / team FGM',
		scale: 'fraction_0_to_1', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['fgm', 'ast'], requiredTeamFields: ['fgm'], requiredOpponentFields: [],
		denominator: 'team FGM (full-game, not on-court)',
		minuteConvention: 'none — no minutes term; team FGM is a full-game total',
		nullPolicy: 'null when player FGM/AST or team FGM is missing, or team FGM is non-positive',
		exclusions: ['non-player summary rows', 'rows whose same-game team row is absent', 'team-games with zero FGM'],
	},
	{
		key: 'turnoverPercentage', label: 'TOV%', apiField: 'boxRates.values.turnoverPercentage',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'TOV / (FGA + 0.44 * FTA + TOV)',
		scale: 'fraction_0_to_1', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['tov', 'fga', 'fta'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'player FGA + 0.44 * player FTA + player TOV (possession-use share, not the team possession estimate)',
		minuteConvention: 'none — per-use share, game length cancels',
		nullPolicy: 'null when any input is missing or the denominator is non-positive',
		exclusions: ['non-player summary rows', 'rows with a non-positive use denominator'],
	},
	{
		key: 'usageEstimate', label: 'USG%', apiField: 'derivedAnalysis.usageEstimate.value',
		formulaVersion: FORMULA_VERSIONS.usage,
		formula: '100 * (FGA + 0.44 * FTA + TOV) * (team minutes / 5) / (player minutes * (team FGA + 0.44 * team FTA + team TOV))',
		// Provider USG is not reproduced for every row, so it never earns provider parity.
		scale: 'percent_points', providerField: 'USG', status: 'box_derived_only',
		requiredPlayerFields: ['fga', 'fta', 'tov', 'min'], requiredTeamFields: ['fga', 'fta', 'tov', 'min'], requiredOpponentFields: [],
		denominator: 'player minutes * team use total; team minutes / 5 is the game-minute convention',
		minuteConvention: 'team minutes / 5 divides the team total into five player slots; overtime inflates team minutes, so the share stays defined',
		nullPolicy: 'null for zero/invalid player minutes, missing inputs, or a non-positive team denominator; provider rows rounded to whole seconds can differ for very short appearances',
		exclusions: ['non-player summary rows', 'DNP and inactive rows', 'zero-minute rows', 'rows whose same-game team row is missing'],
	},
	{
		key: 'offensiveReboundPercentage', label: 'ORB%', apiField: 'boxRates.values.offensiveReboundPercentage',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'ORB * (team minutes / 5) / (player minutes * (team ORB + opponent DRB))',
		scale: 'fraction_0_to_1', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['oreb', 'min'], requiredTeamFields: ['oreb', 'min'], requiredOpponentFields: ['dreb'],
		denominator: 'player minutes * available offensive rebounds (team ORB + opponent DRB)',
		minuteConvention: 'team minutes / 5 as the team slot count; both sides of the game are pooled, so overtime is included in team minutes and in the rebound opportunity set together',
		nullPolicy: 'null when minutes are missing/zero or any rebound field is missing, or the denominator is non-positive',
		exclusions: ['non-player summary rows', 'zero/missing-minute rows', 'rows whose team or opponent team row is missing'],
	},
	{
		key: 'defensiveReboundPercentage', label: 'DRB%', apiField: 'boxRates.values.defensiveReboundPercentage',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'DRB * (team minutes / 5) / (player minutes * (team DRB + opponent ORB))',
		scale: 'fraction_0_to_1', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['dreb', 'min'], requiredTeamFields: ['dreb', 'min'], requiredOpponentFields: ['oreb'],
		denominator: 'player minutes * available defensive rebounds (team DRB + opponent ORB)',
		minuteConvention: 'as ORB% — team minutes / 5, overtime included on both sides',
		nullPolicy: 'as ORB% — null on missing minutes/inputs or a non-positive denominator',
		exclusions: ['non-player summary rows', 'zero/missing-minute rows', 'rows whose team or opponent team row is missing'],
	},
	{
		key: 'totalReboundPercentage', label: 'TRB%', apiField: 'boxRates.values.totalReboundPercentage',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'REB * (team minutes / 5) / (player minutes * (team REB + opponent REB))',
		scale: 'fraction_0_to_1', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['reb', 'min'], requiredTeamFields: ['reb', 'min'], requiredOpponentFields: ['reb'],
		denominator: 'player minutes * total rebounds in the game (team REB + opponent REB)',
		minuteConvention: 'as ORB% — team minutes / 5, overtime included on both sides',
		nullPolicy: 'as ORB% — null on missing minutes/inputs or a non-positive denominator',
		exclusions: ['non-player summary rows', 'zero/missing-minute rows', 'rows whose team or opponent team row is missing', 'team-games where team REB and player REB sums disagree stay available but are reported separately'],
	},
	{
		key: 'assistPercentage', label: 'AST%', apiField: 'boxRates.values.assistPercentage',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'AST / ((player minutes / (team minutes / 5)) * team FGM - player FGM)',
		scale: 'fraction_0_to_1', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['ast', 'fgm', 'min'], requiredTeamFields: ['fgm', 'min'], requiredOpponentFields: [],
		denominator: 'teammate made field goals while the player is on court, estimated as (minutes share * team FGM) - player FGM',
		minuteConvention: 'player minutes / (team minutes / 5) turns the full-game team FGM total into the player\'s on-court share',
		nullPolicy: 'null when minutes or counts are missing, or when the on-court teammate-FGM estimate is non-positive (e.g. a player who made every team field goal while on court)',
		exclusions: ['non-player summary rows', 'zero/missing-minute rows', 'rows whose same-game team row is missing', 'rows with a non-positive on-court teammate-FGM estimate'],
	},
	{
		key: 'stealPercentage', label: 'STL%', apiField: 'boxRates.values.stealPercentage',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'STL * (team minutes / 5) / (player minutes * opponent possessions)',
		scale: 'fraction_0_to_1', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['stl', 'min'], requiredTeamFields: ['min'], requiredOpponentFields: ['fga', 'oreb', 'tov', 'fta'],
		denominator: 'player minutes * opponent box-estimated possessions (box_estimate_v1: FGA - OREB + TOV + 0.44 * FTA)',
		minuteConvention: 'team minutes / 5; the denominator uses an estimated possession count, never a provider-measured one, so the value is estimate-on-estimate',
		nullPolicy: 'null when minutes are missing/zero or the estimated opponent possessions are missing/non-positive',
		exclusions: ['non-player summary rows', 'zero/missing-minute rows', 'rows whose opponent team row is missing', 'opponent team-games with a non-positive box possession estimate'],
	},
	{
		key: 'blockPercentage', label: 'BLK%', apiField: 'boxRates.values.blockPercentage',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'BLK * (team minutes / 5) / (player minutes * (opponent FGA - opponent 3PA))',
		scale: 'fraction_0_to_1', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['blk', 'min'], requiredTeamFields: ['min'], requiredOpponentFields: ['fga', 'fg3a'],
		denominator: 'player minutes * opponent two-point attempts',
		minuteConvention: 'team minutes / 5; opponent two-point attempts are a full-game totals proxy for on-court exposure',
		nullPolicy: 'null when minutes are missing/zero, opponent attempt counts are missing, or opponent FGA does not exceed opponent 3PA',
		exclusions: ['non-player summary rows', 'zero/missing-minute rows', 'rows whose opponent team row is missing'],
	},
	{
		key: 'pointsPerShot', label: 'PPS', apiField: 'boxRates.values.pointsPerShot',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: 'PTS / FGA (free throws excluded by definition)',
		scale: 'count_ratio', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['pts', 'fga'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'player FGA',
		minuteConvention: 'none — per-attempt rate',
		nullPolicy: 'null when PTS or FGA is missing, or when FGA is non-positive',
		exclusions: ['non-player summary rows', 'rows whose FGA is missing/non-positive'],
	},
	{
		key: 'paceAdjustedPointsPerMinute', label: 'PPR', apiField: 'boxRates.values.paceAdjustedPointsPerMinute',
		formulaVersion: FORMULA_VERSIONS.boxRates, formula: '100 * (league pace / team pace) * ((AST * 2/3 - TOV) / player minutes)',
		scale: 'percent_points', providerField: null, status: 'box_derived_only',
		requiredPlayerFields: ['ast', 'tov', 'min'], requiredTeamFields: ['min'], requiredOpponentFields: [],
		denominator: 'player minutes scaled by a league/team pace ratio',
		minuteConvention: 'both paces are resolved by the static three-source resolver; PPR is null when either is unavailable',
		nullPolicy: 'null when minutes are missing/non-positive, AST or TOV is missing, or either pace is unavailable/non-positive',
		exclusions: ['zero/missing-minute rows', 'rows whose team or league pace is unavailable', 'rows whose same-game team row is missing'],
	},
	{
		key: 'totalShootingPercentage', label: 'Total S%', apiField: null,
		formulaVersion: null, formula: 'FG% + FT% + 3P% (sum of three percentage points)',
		scale: 'percent_points', providerField: null, status: 'specified_not_implemented',
		requiredPlayerFields: ['fgm', 'fga', 'ftm', 'fta', 'fg3m', 'fg3a'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'three separate denominators (FGA, FTA, 3PA)',
		minuteConvention: 'none',
		nullPolicy: 'not implemented; a sum over three denominators has no single missing-input rule and can exceed 100%',
		exclusions: ['not published: nonstandard composite that double-counts 3P inside FG%; remains research-only'],
	},
	{
		key: 'doubleDouble', label: 'Double-double', apiField: null,
		formulaVersion: FORMULA_VERSIONS.thresholds, formula: 'count of games with >= 10 in two of PTS, REB, AST, BLK, STL',
		scale: 'game_count', providerField: null, status: 'specified_not_implemented',
		requiredPlayerFields: ['pts', 'reb', 'ast', 'blk', 'stl'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'eligible games (all five categories observed)',
		minuteConvention: 'game-level flag; no minutes term, but zero-minute rows cannot qualify',
		nullPolicy: 'not implemented; a missing category must not be read as zero, so the row is ineligible rather than a non-achievement',
		exclusions: ['not published: threshold counting is specified but has no implementation or API field'],
	},
	{
		key: 'tripleDouble', label: 'Triple-double', apiField: null,
		formulaVersion: FORMULA_VERSIONS.thresholds, formula: 'count of games with >= 10 in three of PTS, REB, AST, BLK, STL',
		scale: 'game_count', providerField: null, status: 'specified_not_implemented',
		requiredPlayerFields: ['pts', 'reb', 'ast', 'blk', 'stl'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'eligible games (all five categories observed)',
		minuteConvention: 'game-level flag; zero-minute rows cannot qualify',
		nullPolicy: 'not implemented; same missing-category rule as double-double',
		exclusions: ['not published: threshold counting is specified but has no implementation or API field'],
	},
	{
		key: 'fortyPointGames', label: '40 PTS', apiField: null,
		formulaVersion: FORMULA_VERSIONS.thresholds, formula: 'count of games with PTS >= 40',
		scale: 'game_count', providerField: null, status: 'specified_not_implemented',
		requiredPlayerFields: ['pts'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'eligible games (PTS observed)',
		minuteConvention: 'game-level flag; zero-minute rows cannot qualify',
		nullPolicy: 'not implemented; a missing PTS makes the row ineligible, never a non-achievement',
		exclusions: ['not published: threshold counting is specified but has no implementation or API field'],
	},
	{
		key: 'twentyReboundGames', label: '20 REB', apiField: null,
		formulaVersion: FORMULA_VERSIONS.thresholds, formula: 'count of games with REB >= 20',
		scale: 'game_count', providerField: null, status: 'specified_not_implemented',
		requiredPlayerFields: ['reb'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'eligible games (REB observed)',
		minuteConvention: 'game-level flag; zero-minute rows cannot qualify',
		nullPolicy: 'not implemented; a missing REB makes the row ineligible, never a non-achievement',
		exclusions: ['not published: threshold counting is specified but has no implementation or API field'],
	},
	{
		key: 'twentyAssistGames', label: '20 AST', apiField: null,
		formulaVersion: FORMULA_VERSIONS.thresholds, formula: 'count of games with AST >= 20',
		scale: 'game_count', providerField: null, status: 'specified_not_implemented',
		requiredPlayerFields: ['ast'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'eligible games (AST observed)',
		minuteConvention: 'game-level flag; zero-minute rows cannot qualify',
		nullPolicy: 'not implemented; a missing AST makes the row ineligible, never a non-achievement',
		exclusions: ['not published: threshold counting is specified but has no implementation or API field'],
	},
	{
		key: 'technicalFouls', label: 'TECHS', apiField: null,
		formulaVersion: null, formula: 'count of technical fouls by player',
		scale: 'game_count', providerField: null, status: 'unavailable_source',
		requiredPlayerFields: ['tech'], requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'eligible games (a technical-foul observation exists)',
		minuteConvention: 'not applicable',
		nullPolicy: 'unavailable, not zero: no normalized table carries a technical-foul column, and personal fouls are a different statistic',
		exclusions: ['every row — no technical-foul field exists in any of the nine normalized databases'],
	},
]);

/**
 * Team/opponent metrics for Gate A step 3. They are separate from the player
 * rate registry because their unit of analysis is the team-game, not the player
 * row. B.League is the only inspected league that publishes provider-native
 * `POSS`/`OFFRTG`/`DEFRTG`/`NETRTG`, so it is the first independent comparator
 * for the box possession estimate.
 */
export const TEAM_RATING_METRICS = Object.freeze([
	{
		key: 'estimatedPossessions', label: 'POSS (box estimate)', apiField: 'metrics.possessions',
		formulaVersion: FORMULA_VERSIONS.teamRatings, formula: 'FGA - OREB + TOV + 0.44 * FTA',
		scale: 'possessions', providerField: 'POSS', status: 'box_derived_only',
		requiredTeamFields: ['fga', 'oreb', 'tov', 'fta'], requiredOpponentFields: [],
		denominator: 'none — a count estimate, not a rate',
		minuteConvention: 'full-game team totals; overtime adds possessions, which the count already includes',
		nullPolicy: 'null when any input is missing or the estimate is non-positive; never clamped or imputed as zero',
		exclusions: ['team-games without a same-game opponent team row', 'non-final or incomplete team rows'],
	},
	{
		key: 'offensiveRating', label: 'ORtg', apiField: 'metrics.offensive_rating',
		formulaVersion: FORMULA_VERSIONS.teamRatings,
		formula: '100 * team PTS / own box-estimated possessions',
		scale: 'points_per_100_possessions', providerField: 'OFFRTG', status: 'box_derived_only',
		requiredTeamFields: ['pts', 'fga', 'oreb', 'tov', 'fta'], requiredOpponentFields: [],
		denominator: 'own box-estimated possessions (box_estimate_v1)',
		minuteConvention: 'a per-possession rate; team minutes cancel, and the possession count includes overtime',
		nullPolicy: 'null when points or any possession input is missing, or the estimate is non-positive',
		exclusions: ['team-games without a same-game opponent team row', 'team-games with a non-positive possession estimate'],
	},
	{
		key: 'defensiveRating', label: 'DRtg', apiField: 'metrics.defensive_rating',
		formulaVersion: FORMULA_VERSIONS.teamRatings,
		formula: '100 * opponent PTS / opponent box-estimated possessions',
		scale: 'points_per_100_possessions', providerField: 'DEFRTG', status: 'box_derived_only',
		requiredTeamFields: [], requiredOpponentFields: ['pts', 'fga', 'oreb', 'tov', 'fta'],
		denominator: 'opponent box-estimated possessions (possessions faced)',
		minuteConvention: 'a per-possession rate; the opponent possession count includes overtime',
		nullPolicy: 'null when opponent points or any opponent possession input is missing, or the estimate is non-positive',
		exclusions: ['team-games without a same-game opponent team row', 'team-games with a non-positive opponent possession estimate'],
	},
	{
		key: 'netRating', label: 'Net rating', apiField: 'metrics.net_rating',
		formulaVersion: FORMULA_VERSIONS.teamRatings, formula: 'ORtg - DRtg (unrounded)',
		scale: 'points_per_100_possessions', providerField: 'NETRTG', status: 'box_derived_only',
		requiredTeamFields: ['pts', 'fga', 'oreb', 'tov', 'fta'],
		requiredOpponentFields: ['pts', 'fga', 'oreb', 'tov', 'fta'],
		denominator: 'difference of two per-100-possession rates',
		minuteConvention: 'inherits both possession counts; it is not a point-differential proxy',
		nullPolicy: 'null when either rating is null; never substitute raw point differential',
		exclusions: ['team-games without a same-game opponent team row', 'team-games where either rating is unavailable'],
	},
	{
		key: 'pace', label: 'Pace', apiField: 'metrics.pace',
		formulaVersion: FORMULA_VERSIONS.teamRatings,
		formula: '(own estimated possessions + opponent estimated possessions) / 2',
		scale: 'possessions', providerField: null, status: 'box_derived_only',
		requiredTeamFields: ['fga', 'oreb', 'tov', 'fta'], requiredOpponentFields: ['fga', 'oreb', 'tov', 'fta'],
		denominator: 'none — mean of two possession counts',
		minuteConvention: 'full-game possession counts; overtime is included in the counts, never rescaled by minutes',
		nullPolicy: 'null when either possession estimate is null; no per-minute rescaling',
		exclusions: ['team-games without a same-game opponent team row', 'team-games with a non-positive possession estimate'],
	},
	{
		key: 'opponentFic40Context', label: 'Opponent FIC40',
		apiField: 'derivedAnalysis.opponentTeamFic40Context.value',
		formulaVersion: FORMULA_VERSIONS.opponentFic40,
		formula: "unweighted mean of eligible opposing players' game FIC40",
		scale: 'points_per_40_minutes', providerField: null, status: 'box_derived_only',
		requiredTeamFields: [], requiredOpponentFields: [],
		denominator: 'eligible opposing player rows',
		minuteConvention: 'inherits each opposing player FIC40; overtime enters through minutes actually played',
		nullPolicy: 'null when no opposing player is eligible; DNP, zero-minute and incomplete rows are excluded, not zero',
		exclusions: ['opposing DNP/inactive rows', 'opposing zero-minute rows', 'opposing rows with a missing or malformed count'],
	},
]);

/** Compute one team rating from a same-game team row and its opponent row. */
export function computeTeamRating(metricKey, team, opponent) {
	const teamPoss = teamPossessions(team);
	const opponentPoss = teamPossessions(opponent);
	const teamPts = number(team?.pts);
	const opponentPts = number(opponent?.pts);
	const offensiveRating = teamPoss === null || teamPts === null ? null : 100 * teamPts / teamPoss;
	const defensiveRating = opponentPoss === null || opponentPts === null ? null : 100 * opponentPts / opponentPoss;
	switch (metricKey) {
		case 'estimatedPossessions': return { value: teamPoss, numerator: null, denominator: null };
		case 'offensiveRating': return { value: offensiveRating, numerator: teamPts === null ? null : 100 * teamPts, denominator: teamPoss };
		case 'defensiveRating': return { value: defensiveRating, numerator: opponentPts === null ? null : 100 * opponentPts, denominator: opponentPoss };
		case 'netRating': return {
			value: offensiveRating === null || defensiveRating === null ? null : offensiveRating - defensiveRating,
			numerator: null, denominator: null,
		};
		case 'pace': return {
			value: teamPoss === null || opponentPoss === null ? null : (teamPoss + opponentPoss) / 2,
			numerator: null, denominator: null,
		};
		default:
			throw new Error(`No team rating registered for metric ${metricKey}`);
	}
}

function number(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function parseMinutes(value) {
	if (value === null || value === undefined) return null;
	const raw = String(value).trim();
	if (!raw || raw === 'DNP') return null;
	const parsed = raw.includes(':') ? Number(raw.split(':')[0]) + Number(raw.split(':')[1]) / 60 : Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Buckets a player-minute-sum-versus-team-minute difference. Sub-second spread is
 * display rounding; anything above a minute in a fixed-length competition is an
 * overtime or roster-completeness signal, not a rounding artifact.
 */
function minuteErrorBucket(error) {
	if (error <= 1e-9) return 'exact';
	if (error <= 1 / 60) return 'withinOneSecond';
	if (error <= 1) return 'withinOneMinute';
	if (error <= 5) return 'withinFiveMinutes';
	return 'overFiveMinutes';
}

function round(value, digits = 4) {
	const scale = 10 ** digits;
	return Math.round((value + Number.EPSILON) * scale) / scale;
}

function ratio(numerator, denominator) {
	if (numerator === null || denominator === null) return null;
	if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return null;
	return denominator > 0 ? numerator / denominator : null;
}

function isNonPlayerSummaryRow(row) {
	const playerId = String(row.player_id ?? '').trim().toLowerCase();
	const playerName = String(row.player_name ?? '').trim().toLowerCase();
	return playerId.endsWith('_team') || playerName === 'team/bench' || playerName === 'team';
}

function teamPossessions(row) {
	const fga = number(row?.fga), oreb = number(row?.oreb), tov = number(row?.tov), fta = number(row?.fta);
	return fga === null || oreb === null || tov === null || fta === null ? null : fga - oreb + tov + 0.44 * fta;
}

/** Report a path relative to the repository so committed artifacts carry no absolute paths. */
function displayPath(value) {
	const relative = path.relative(ROOT, value);
	return relative && !relative.startsWith('..') ? relative : value;
}

/**
 * Build the metric input context for one player row. Field names and derivation
 * mirror `PlayerBoxRateInput` in `cloudflare/packages/analysis/src/index.ts`.
 */
export function buildMetricContext(row, team, opponent, effectiveTeamMinutes = null) {
	const playerMinutes = parseMinutes(row.min);
	const teamMinutes = parseMinutes(team?.min);
	const resolvedTeamMinutes = effectiveTeamMinutes ?? teamMinutes;
	return {
		row, team: team ?? null, opponent: opponent ?? null,
		playerMinutes: playerMinutes === null || playerMinutes <= 0 ? null : playerMinutes,
		teamMinutes: teamMinutes === null || teamMinutes <= 0 ? null : teamMinutes,
		effectiveTeamMinutes: resolvedTeamMinutes === null || resolvedTeamMinutes <= 0 ? null : resolvedTeamMinutes,
		gameMinutes: resolvedTeamMinutes === null || resolvedTeamMinutes <= 0 ? null : resolvedTeamMinutes / 5,
		opponentPossessions: teamPossessions(opponent ?? null),
		pts: number(row.pts), reb: number(row.reb), ast: number(row.ast), stl: number(row.stl),
		blk: number(row.blk), fga: number(row.fga), fgm: number(row.fgm), fg3m: number(row.fg3m),
		fg3a: number(row.fg3a), fta: number(row.fta), ftm: number(row.ftm), tov: number(row.tov),
		oreb: number(row.oreb), dreb: number(row.dreb),
		teamFgm: number(team?.fgm), teamFga: number(team?.fga), teamFta: number(team?.fta),
		teamTov: number(team?.tov), teamOreb: number(team?.oreb), teamDreb: number(team?.dreb),
		teamReb: number(team?.reb), teamAst: number(team?.ast),
		opponentOreb: number(opponent?.oreb), opponentDreb: number(opponent?.dreb),
		opponentReb: number(opponent?.reb), opponentFga: number(opponent?.fga), opponentFg3a: number(opponent?.fg3a),
	};
}

const FIELD_LOOKUP = {
	pts: (c) => c.pts, reb: (c) => c.reb, ast: (c) => c.ast, stl: (c) => c.stl, blk: (c) => c.blk,
	fga: (c) => c.fga, fgm: (c) => c.fgm, fg3m: (c) => c.fg3m, fg3a: (c) => c.fg3a,
	fta: (c) => c.fta, ftm: (c) => c.ftm, tov: (c) => c.tov, oreb: (c) => c.oreb, dreb: (c) => c.dreb,
	min: (c) => c.playerMinutes,
	team_fgm: (c) => c.teamFgm, team_fga: (c) => c.teamFga, team_fta: (c) => c.teamFta,
	team_tov: (c) => c.teamTov, team_oreb: (c) => c.teamOreb, team_dreb: (c) => c.teamDreb,
	team_reb: (c) => c.teamReb, 	team_min: (c) => c.effectiveTeamMinutes ?? c.teamMinutes,
	opponent_oreb: (c) => c.opponentOreb, opponent_dreb: (c) => c.opponentDreb,
	opponent_reb: (c) => c.opponentReb, opponent_fga: (c) => c.opponentFga,
	opponent_fg3a: (c) => c.opponentFg3a, opponent_possessions: (c) => c.opponentPossessions,
};

/** Compute numerator/denominator/value for one metric from a metric context. */
export function computeMetric(metricKey, context) {
	const c = context;
	const reboundScaling = c.gameMinutes !== null && c.playerMinutes !== null ? c.gameMinutes : null;
	const reboundAvailable = reboundScaling !== null && c.playerMinutes !== null;
	switch (metricKey) {
		case 'playerFic40': {
			const counts = [c.pts, c.reb, c.ast, c.stl, c.blk, c.fga, c.fgm, c.fta, c.ftm, c.tov];
			if (counts.some((value) => value === null) || c.playerMinutes === null) return make(null, null);
			const fic = c.pts + c.reb + c.ast + c.stl + c.blk - (c.fga - c.fgm) - (c.fta - c.ftm) - c.tov;
			return make(40 * fic, c.playerMinutes);
		}
		case 'trueShootingPercentage':
			return make(c.pts, c.fga === null || c.fta === null ? null : 2 * (c.fga + 0.44 * c.fta));
		case 'effectiveFieldGoalPercentage':
			return make(c.fgm === null || c.fg3m === null ? null : c.fgm + 0.5 * c.fg3m, c.fga);
		case 'freeThrowsPerFieldGoalAttempt':
			return make(c.fta, c.fga);
		case 'pointsPerShot':
			return make(c.pts, c.fga);
		case 'paceAdjustedPointsPerMinute': {
			if (c.playerMinutes === null || c.playerMinutes <= 0
				|| c.teamPace === null || c.teamPace === undefined || c.teamPace <= 0
				|| c.leaguePace === null || c.leaguePace === undefined || c.leaguePace <= 0
				|| c.ast === null || c.tov === null) return make(null, null);
			return make(100 * (c.leaguePace / c.teamPace) * (c.ast * 2 / 3 - c.tov), c.playerMinutes);
		}
		case 'assistsPerTurnover':
			return make(c.ast, c.tov);
		case 'stealsPerTurnover':
			return make(c.stl, c.tov);
		case 'handsOnBuckets':
			return make(c.fgm === null || c.ast === null ? null : c.fgm + c.ast, c.teamFgm);
		case 'turnoverPercentage':
			return make(c.tov, c.fga === null || c.fta === null || c.tov === null ? null : c.fga + 0.44 * c.fta + c.tov);
		case 'usageEstimate': {
			if (!reboundAvailable || c.teamFga === null || c.teamFta === null || c.teamTov === null) return make(null, null);
			const playerUse = c.fga === null || c.fta === null || c.tov === null ? null : c.fga + 0.44 * c.fta + c.tov;
			const teamUse = c.teamFga + 0.44 * c.teamFta + c.teamTov;
			const computed = ratio(playerUse === null ? null : 100 * playerUse * reboundScaling,
				c.playerMinutes === null || playerUse === null ? null : c.playerMinutes * teamUse);
			return { numerator: playerUse === null ? null : playerUse * reboundScaling, denominator: c.playerMinutes === null ? null : c.playerMinutes * teamUse, value: computed };
		}
		case 'offensiveReboundPercentage': {
			const denominator = reboundScaling === null || c.teamOreb === null || c.opponentDreb === null ? null : c.playerMinutes * (c.teamOreb + c.opponentDreb);
			return make(c.oreb === null || reboundScaling === null ? null : c.oreb * reboundScaling, denominator);
		}
		case 'defensiveReboundPercentage': {
			const denominator = reboundScaling === null || c.teamDreb === null || c.opponentOreb === null ? null : c.playerMinutes * (c.teamDreb + c.opponentOreb);
			return make(c.dreb === null || reboundScaling === null ? null : c.dreb * reboundScaling, denominator);
		}
		case 'totalReboundPercentage': {
			const denominator = reboundScaling === null || c.teamReb === null || c.opponentReb === null ? null : c.playerMinutes * (c.teamReb + c.opponentReb);
			return make(c.reb === null || reboundScaling === null ? null : c.reb * reboundScaling, denominator);
		}
		case 'assistPercentage': {
			const denominator = reboundScaling === null || c.teamFgm === null || c.fgm === null ? null : (c.playerMinutes / reboundScaling) * c.teamFgm - c.fgm;
			return make(c.ast, denominator);
		}
		case 'stealPercentage': {
			const denominator = reboundScaling === null || c.opponentPossessions === null ? null : c.playerMinutes * c.opponentPossessions;
			return make(c.stl === null || reboundScaling === null ? null : c.stl * reboundScaling, denominator);
		}
		case 'blockPercentage': {
			const opponentTwoPointAttempts = c.opponentFga === null || c.opponentFg3a === null ? null : c.opponentFga - c.opponentFg3a;
			const denominator = reboundScaling === null || opponentTwoPointAttempts === null ? null : c.playerMinutes * opponentTwoPointAttempts;
			return make(c.blk === null || reboundScaling === null ? null : c.blk * reboundScaling, denominator);
		}
		default:
			throw new Error(`No box formula registered for metric ${metricKey}`);
	}
}

function make(numerator, denominator) {
	if (numerator === null || denominator === null) return { numerator: null, denominator: null, value: null };
	return { numerator, denominator, value: denominator > 0 ? numerator / denominator : null };
}

/** Player FIC40 with its raw FIC and minutes, mirroring `calculatePlayerFic40`. */
export function computePlayerFic40(context) {
	const { numerator, denominator, value } = computeMetric('playerFic40', context);
	return {
		value: value === null ? null : round(value),
		fic: numerator === null ? null : round(numerator / 40),
		minutes: denominator,
	};
}

/** Fields required to evaluate one metric, as normalized-context keys. */
function requiredContextKeys(metric) {
	return [
		metric.requiredPlayerFields.map((field) => FIELD_LOOKUP[field] ? field : field),
		metric.requiredTeamFields.map((field) => `team_${field}`),
		metric.requiredOpponentFields.map((field) => `opponent_${field}`),
	].flat();
}

function missingFieldsFor(metric, context) {
	return requiredContextKeys(metric).filter((key) => {
		const lookup = FIELD_LOOKUP[key];
		return lookup ? lookup(context) === null : false;
	});
}

/**
 * Frozen fixture from `cloudflare/packages/analysis/src/index.test.mjs`
 * (the `player-box-rates-v1` reconciliation test). Replaying it here proves this
 * audit's formulas have not drifted from the shipped implementation.
 */
const SELF_CHECK_FIXTURE = Object.freeze({
	input: {
		playerMinutes: '24:00', teamMinutes: '240:00',
		pts: 20, reb: 5, ast: 4, stl: 1, blk: 1, fga: 15, fgm: 8, fg3m: 2,
		oreb: 2, dreb: 3, fta: 4, ftm: 3, tov: 2,
		teamFgm: 35, teamFga: 80, teamFta: 20, teamTov: 12,
		teamOreb: 10, teamDreb: 25, teamReb: 35,
		opponentOreb: 8, opponentDreb: 28, opponentReb: 36, opponentPossessions: 90.92,
		opponentFga: 78, opponentFg3a: 28,
	},
	expected: {
		trueShootingPercentage: 0.5967, effectiveFieldGoalPercentage: 0.6,
		freeThrowsPerFieldGoalAttempt: 0.2667, offensiveReboundPercentage: 0.1053,
		defensiveReboundPercentage: 0.1818, totalReboundPercentage: 0.1408,
		assistPercentage: 0.4211, stealPercentage: 0.022, blockPercentage: 0.04,
		turnoverPercentage: 0.1066, handsOnBuckets: 0.3429,
		assistsPerTurnover: 2, stealsPerTurnover: 0.5,
		pointsPerShot: 1.3333, paceAdjustedPointsPerMinute: null,
	},
});

/**
 * Frozen FIC40 fixture from `cloudflare/packages/analysis/src/index.test.mjs`
 * ("player FIC40 uses complete box counts and parsed positive player minutes").
 * It pins the FIC40 formula independently of the box-rate fixture.
 */
const FIC40_SELF_CHECK_FIXTURE = Object.freeze({
	input: {
		playerMinutes: '20:00', pts: 20, reb: 5, ast: 4, stl: 1, blk: 1,
		fga: 15, fgm: 8, fta: 4, ftm: 3, tov: 2,
	},
	expected: { fic: 21, value: 42 },
});

export function runFic40SelfCheck() {
	const fixture = FIC40_SELF_CHECK_FIXTURE.input;
	const context = {
		...fixture,
		playerMinutes: parseMinutes(fixture.playerMinutes),
		teamMinutes: null,
		effectiveTeamMinutes: null,
		gameMinutes: null,
	};
	const computed = computePlayerFic40(context);
	return {
		fixture: 'cloudflare/packages/analysis/src/index.test.mjs player FIC40 fixture',
		passed: computed.fic === FIC40_SELF_CHECK_FIXTURE.expected.fic
			&& computed.value === FIC40_SELF_CHECK_FIXTURE.expected.value,
		expected: FIC40_SELF_CHECK_FIXTURE.expected, computed,
	};
}

export function runFormulaSelfCheck() {
	const fixture = SELF_CHECK_FIXTURE.input;
	const context = {
		...fixture,
		playerMinutes: parseMinutes(fixture.playerMinutes),
		teamMinutes: parseMinutes(fixture.teamMinutes),
		gameMinutes: parseMinutes(fixture.teamMinutes) / 5,
	};
	const comparisons = Object.entries(SELF_CHECK_FIXTURE.expected).map(([metricKey, expected]) => {
		const { value } = computeMetric(metricKey, context);
		const rounded = value === null ? null : round(value);
		return { metricKey, expected, computed: rounded, matches: rounded === expected };
	});
	return {
		fixture: 'cloudflare/packages/analysis/src/index.test.mjs player-box-rates-v1 fixture',
		passed: comparisons.every((comparison) => comparison.matches),
		comparisons,
	};
}

function summarizeErrors(values) {
	const sorted = [...values].sort((a, b) => a.absoluteError - b.absoluteError);
	const quantile = (fraction) => sorted.length ? sorted[Math.floor((sorted.length - 1) * fraction)]?.absoluteError ?? null : null;
	return {
		compared: sorted.length,
		meanAbsoluteError: sorted.length ? sorted.reduce((sum, value) => sum + value.absoluteError, 0) / sorted.length : null,
		p50AbsoluteError: quantile(0.5), p90AbsoluteError: quantile(0.9), p95AbsoluteError: quantile(0.95),
		maxAbsoluteError: sorted.at(-1)?.absoluteError ?? null,
		within1e_9: sorted.filter((value) => value.absoluteError <= 1e-9).length,
		within0_0001: sorted.filter((value) => value.absoluteError <= 1e-4).length,
		within0_01: sorted.filter((value) => value.absoluteError <= 0.01).length,
		largeResiduals: sorted.filter((value) => value.absoluteError > 1).slice(-8).reverse(),
	};
}

function providerContext(row, team, opponent) {
	return {
		...buildMetricContext({
			min: row.PlayTime, pts: row.Point, reb: row.RB_TOT, ast: row.AS, stl: row.ST, blk: row.BS,
			fga: (number(row.PT2A) ?? 0) + (number(row.PT3A) ?? 0), fgm: (number(row.PT2M) ?? 0) + (number(row.PT3M) ?? 0),
			fg3m: row.PT3M, fg3a: row.PT3A, fta: row.FTA, ftm: row.FTM, tov: row.TO, oreb: row.RB_OFF, dreb: row.RB_DEF,
		}, {
			min: team.PlayTime, fgm: team.PT2M === null || team.PT2M === undefined ? null : (team.PT2M ?? 0) + (team.PT3M ?? 0),
			fga: (number(team.PT2A) ?? 0) + (number(team.PT3A) ?? 0), fta: team.FTA, tov: team.TO,
			oreb: team.RB_OFF, dreb: team.RB_DEF, reb: team.RB_TOT,
		}, opponent ? {
			fga: (number(opponent.PT2A) ?? 0) + (number(opponent.PT3A) ?? 0), fg3a: opponent.PT3A,
			oreb: opponent.RB_OFF, dreb: opponent.RB_DEF, reb: opponent.RB_TOT, tov: opponent.TO, fta: opponent.FTA,
		} : null),
	};
}

/**
 * Provider comparison for B.League captured raw game responses. The provider
 * publishes EFG, TS, AST_TO and USG on player rows and OFFRTG/DEFRTG/NETRTG/POSS
 * on team rows; nothing else in this matrix has a provider comparator.
 */
export function auditProviderParity(inputDirectory = DEFAULT_PROVIDER_DIRECTORY) {
	const comparisons = Object.fromEntries(DESCRIPTIVE_METRICS
		.filter((metric) => metric.providerField !== null).map((metric) => [metric.key, []]));
	const publishedFieldPresence = Object.fromEntries(DESCRIPTIVE_METRICS.map((metric) => [metric.key,
		{ providerField: metric.providerField, published: metric.providerField !== null }]));
	const games = new Set();
	const contractNullCounts = Object.fromEntries(DESCRIPTIVE_METRICS
		.filter((metric) => metric.providerField !== null).map((metric) => [metric.key, 0]));
	let teamRows = 0, playerRows = 0, zeroTurnoverProviderZeros = 0;
	const files = fs.readdirSync(inputDirectory).filter((name) => name.endsWith('.json')).sort();
	for (const file of files) {
		const gameId = path.basename(file, '.json');
		const game = JSON.parse(fs.readFileSync(path.join(inputDirectory, file), 'utf8'));
		if (!Array.isArray(game.HomeBoxscores) || !Array.isArray(game.AwayBoxscores)) continue;
		const sides = [
			{ rows: game.HomeBoxscores, opponentRows: game.AwayBoxscores },
			{ rows: game.AwayBoxscores, opponentRows: game.HomeBoxscores },
		];
		const fullGame = sides.map(({ rows, opponentRows }) => ({
			rows,
			team: rows.find((row) => row.Category === 3 && row.PeriodCategory === 18) ?? null,
			opponent: opponentRows.find((row) => row.Category === 3 && row.PeriodCategory === 18) ?? null,
		}));
		if (fullGame.some(({ team }) => team === null)) continue;
		games.add(gameId);
		for (const { rows, team, opponent } of fullGame) {
			teamRows += 1;
			for (const player of rows.filter((row) => row.Category === 1 && row.PeriodCategory === 18)) {
				playerRows += 1;
				const context = providerContext(player, team, opponent);
				for (const metric of DESCRIPTIVE_METRICS.filter((entry) => entry.providerField !== null)) {
					const providerValue = number(player[metric.providerField]);
					const { value } = computeMetric(metric.key, context);
					if (providerValue === null) continue;
					if (value === null) { contractNullCounts[metric.key] += 1; continue; }
					comparisons[metric.key].push({
						gameId, playerId: String(player.PlayerID ?? ''), playTime: player.PlayTime,
						provider: providerValue, calculated: round(value, 6),
						absoluteError: Math.abs(providerValue - value),
					});
				}
				if (number(player.TO) === 0 && number(player.AST_TO) === 0) zeroTurnoverProviderZeros += 1;
			}
		}
	}
	const metrics = Object.fromEntries(DESCRIPTIVE_METRICS.filter((metric) => metric.providerField !== null)
		.map((metric) => [metric.key, {
			label: metric.label, providerField: metric.providerField, ...summarizeErrors(comparisons[metric.key]),
			providerValueContractNull: contractNullCounts[metric.key],
		}]));
	return {
		status: 'reported', league: 'BLEAGUE', season: path.basename(inputDirectory),
		source: 'official B.League full-game box-score summary rows in captured raw game responses',
		capturedGames: games.size, teamRows, playerRows,
		providerScaleNote: 'provider EFG/TS are fractions; USG is percentage points; AST_TO is a count ratio',
		auditedMetrics: metrics,
		publishedFieldPresence,
		zeroTurnoverProviderZeroRows: zeroTurnoverProviderZeros,
		nonParityMetrics: DESCRIPTIVE_METRICS.filter((metric) => metric.providerField === null)
			.map((metric) => ({ key: metric.key, label: metric.label, reason: metric.status === 'unavailable_source'
				? 'no technical-foul field in the captured provider payload'
				: 'provider payload publishes no such field in this capture' })),
	};
}

/**
 * First independent comparator for the box possession estimate: B.League's
 * provider-native team `POSS`/`OFFRTG`/`DEFRTG`/`NETRTG`. The provider reuses one
 * shared possession value for both teams (`possScope: shared_game_estimate`) and
 * derives the ratings from it, so this audit tests the estimate against a value
 * the provider measured instead of against another copy of the box formula.
 *
 * Two input variants are compared because the normalized team row is not the
 * provider's team summary: B.League rebuilds team totals from player rows, which
 * drops rebounds that a team recorded with no player. The provider-native variant
 * isolates that transform effect; the production variant is what the API ships.
 */
export function auditTeamRatingProviderParity(inputDirectory = DEFAULT_PROVIDER_DIRECTORY, options = {}) {
	const comparisons = Object.fromEntries(TEAM_RATING_METRICS
		.filter((metric) => metric.providerField !== null).map((metric) => [metric.key, []]));
	// Same ratings computed from the shipped possession counts, so the headline error is the
	// one the API serves rather than the pre-transform player-sum reference.
	const shippedComparisons = Object.fromEntries(TEAM_RATING_METRICS
		.filter((metric) => metric.providerField !== null).map((metric) => [metric.key, []]));
	const providerInternal = [];
	const providerInputPossessions = [];
	const productionPossessions = [];
	// `shipped` reads the normalized team row from the local SQLite database, which is what
	// the API actually serves. Before the transform change that row was a player sum; after
	// it carries the provider team totals, so this is the variant that answers "does the
	// shipped estimate reproduce the provider value?".
	const shippedPossessions = [];
	const shippedTeamRows = new Map();
	const keyOf = (gameId, name) => `${String(gameId)}:${String(name ?? '').trim().replace(/\s+/g, ' ').toUpperCase()}`;
	for (const row of options.shippedTeamRows || []) {
		shippedTeamRows.set(keyOf(row.game_id, row.team_name), row);
	}
	let shippedRowsMatched = 0;
	// The provider publishes one shared POSS per game and reuses it for both team
	// rows, so a per-team comparison would test our two-team split against a
	// value that has no team split. These collections measure that scope and the
	// game-average comparator the shared value actually calls for.
	const providerPossScope = { gamesWithBothSides: 0, sharedGames: 0, differingGames: 0 };
	const sharedProductionPossessions = [];
	const sharedProviderInputPossessions = [];
	const sharedShippedPossessions = [];
	const reboundGap = { compared: 0, oreb: { sum: 0, max: 0, nonzero: 0 }, dreb: { sum: 0, max: 0, nonzero: 0 }, reb: { sum: 0, max: 0, nonzero: 0 } };
	const playTimeValues = {};
	const games = new Set();
	let teamRows = 0, rowsWithProvider = 0, overtimeTeamRows = 0;
	const files = fs.readdirSync(inputDirectory).filter((name) => name.endsWith('.json')).sort();
	for (const file of files) {
		const gameId = path.basename(file, '.json');
		const game = JSON.parse(fs.readFileSync(path.join(inputDirectory, file), 'utf8'));
		if (!Array.isArray(game.HomeBoxscores) || !Array.isArray(game.AwayBoxscores)) continue;
		const sides = [
			{ rows: game.HomeBoxscores, opponentRows: game.AwayBoxscores },
			{ rows: game.AwayBoxscores, opponentRows: game.HomeBoxscores },
		].map(({ rows }) => ({
			team: rows.find((row) => row.Category === 3 && row.PeriodCategory === 18) ?? null,
			players: rows.filter((row) => row.Category === 1 && row.PeriodCategory === 18),
		}));
		if (sides.some((side) => side.team === null)) continue;
		games.add(gameId);
		const normalized = sides.map(({ team, players }) => {
			const sum = (field) => players.reduce((total, player) => total + (number(player[field]) ?? 0), 0);
			return {
				teamId: String(team.TeamID ?? team.TeamNameE ?? ''),
				teamNames: [team.TeamNameE, team.TeamNameJ, team.TeamName],
				playTime: String(team.PlayTime ?? ''),
				provider: {
					poss: number(team.POSS), offRtg: number(team.OFFRTG), defRtg: number(team.DEFRTG), netRtg: number(team.NETRTG),
					pts: number(team.Point), fga: (number(team.PT2A) ?? 0) + (number(team.PT3A) ?? 0),
					oreb: number(team.RB_OFF), dreb: number(team.RB_DEF), reb: number(team.RB_TOT),
					tov: number(team.TO), fta: number(team.FTA),
				},
				production: {
					pts: number(team.Point), fga: sum('PT2A') + sum('PT3A'),
					oreb: sum('RB_OFF'), dreb: sum('RB_DEF'), reb: sum('RB_TOT'), tov: sum('TO'), fta: sum('FTA'),
				},
			};
		});
		const productionPoss = normalized.map((side) => teamPossessions(side.production));
		const providerInputPoss = normalized.map((side) => side.provider.fga === null || side.provider.oreb === null
			|| side.provider.tov === null || side.provider.fta === null ? null
			: side.provider.fga - side.provider.oreb + side.provider.tov + 0.44 * side.provider.fta);
		const shippedPoss = normalized.map((side) => {
			const row = side.teamNames.map((name) => shippedTeamRows.get(keyOf(gameId, name))).find((candidate) => candidate !== undefined);
			if (!row) return null;
			shippedRowsMatched += 1;
			return teamPossessions(row);
		});
		if (normalized[0].provider.poss !== null && normalized[1].provider.poss !== null) {
			providerPossScope.gamesWithBothSides += 1;
			const sharedPoss = Math.abs(normalized[0].provider.poss - normalized[1].provider.poss) <= 1e-9;
			if (sharedPoss) providerPossScope.sharedGames += 1; else providerPossScope.differingGames += 1;
			if (sharedPoss) {
				const providerValue = normalized[0].provider.poss;
				const pushShared = (bucket, inputs, label) => {
					if (inputs[0] === null || inputs[1] === null) return;
					const calculated = (inputs[0] + inputs[1]) / 2;
					bucket.push({ gameId, provider: providerValue, calculated: round(calculated, 6), absoluteError: Math.abs(providerValue - calculated), inputVariant: label });
				};
				pushShared(sharedProductionPossessions, productionPoss, 'player-summed team totals (pre-transform reference)');
				pushShared(sharedProviderInputPossessions, providerInputPoss, 'provider-native team totals');
				pushShared(sharedShippedPossessions, shippedPoss, 'normalized team rows as shipped');
			}
		}
		for (const [index, side] of normalized.entries()) {
			teamRows += 1;
			if (side.provider.poss !== null || side.provider.offRtg !== null) rowsWithProvider += 1;
			playTimeValues[side.playTime || 'absent'] = (playTimeValues[side.playTime || 'absent'] || 0) + 1;
			if (parseMinutes(side.playTime) !== null && parseMinutes(side.playTime) > 200) overtimeTeamRows += 1;
			if (side.provider.poss === null) continue;
			const opponent = normalized[index === 0 ? 1 : 0];
			const opponentPoss = productionPoss[index === 0 ? 1 : 0];
			const providerPoss = side.provider.poss;
			const providerBox = providerInputPoss[index];
			if (providerBox !== null) providerInputPossessions.push({ gameId, teamId: side.teamId, provider: providerPoss, calculated: round(providerBox, 6), absoluteError: Math.abs(providerPoss - providerBox) });
			if (productionPoss[index] !== null) productionPossessions.push({ gameId, teamId: side.teamId, provider: providerPoss, calculated: round(productionPoss[index], 6), absoluteError: Math.abs(providerPoss - productionPoss[index]) });
			// The provider's own ratings must be arithmetic from its shared POSS; if either
			// identity fails, the provider series is not internally consistent and cannot
			// be used as a comparator at all.
			if (side.provider.offRtg !== null && side.provider.pts !== null) {
				const derived = 100 * side.provider.pts / providerPoss;
				providerInternal.push({ gameId, teamId: side.teamId, kind: 'offRtgFromPoss', provider: side.provider.offRtg, calculated: round(derived, 6), absoluteError: Math.abs(side.provider.offRtg - derived) });
			}
			if (side.provider.offRtg !== null && side.provider.defRtg !== null && side.provider.netRtg !== null) {
				providerInternal.push({ gameId, teamId: side.teamId, kind: 'netRtgFromRatings', provider: side.provider.netRtg, calculated: round(side.provider.offRtg - side.provider.defRtg, 6), absoluteError: Math.abs(side.provider.netRtg - (side.provider.offRtg - side.provider.defRtg)) });
			}
			const computedOff = productionPoss[index] === null || side.provider.pts === null ? null : 100 * side.provider.pts / productionPoss[index];
			const computedDef = opponentPoss === null || opponent.provider.pts === null ? null : 100 * opponent.provider.pts / opponentPoss;
			const push = (key, providerValue, calculated) => {
				if (providerValue === null || calculated === null) return;
				comparisons[key].push({ gameId, teamId: side.teamId, provider: providerValue, calculated: round(calculated, 6), absoluteError: Math.abs(providerValue - calculated) });
			};
			if (shippedPoss[index] !== null) shippedPossessions.push({ gameId, teamId: side.teamId, provider: providerPoss, calculated: round(shippedPoss[index], 6), absoluteError: Math.abs(providerPoss - shippedPoss[index]) });
			push('estimatedPossessions', providerPoss, productionPoss[index]);
			push('offensiveRating', side.provider.offRtg, computedOff);
			push('defensiveRating', side.provider.defRtg, computedDef);
			push('netRating', side.provider.netRtg, computedOff === null || computedDef === null ? null : computedOff - computedDef);
			// The shipped variant: the same identities with the normalized team row's
			// official possession counts in place of the player sums.
			const shippedOff = shippedPoss[index] === null || side.provider.pts === null ? null : 100 * side.provider.pts / shippedPoss[index];
			const shippedDef = shippedPoss[index === 0 ? 1 : 0] === null || opponent.provider.pts === null ? null : 100 * opponent.provider.pts / shippedPoss[index === 0 ? 1 : 0];
			const pushShipped = (key, providerValue, calculated) => {
				if (providerValue === null || calculated === null) return;
				shippedComparisons[key].push({ gameId, teamId: side.teamId, provider: providerValue, calculated: round(calculated, 6), absoluteError: Math.abs(providerValue - calculated) });
			};
			pushShipped('estimatedPossessions', providerPoss, shippedPoss[index]);
			pushShipped('offensiveRating', side.provider.offRtg, shippedOff);
			pushShipped('defensiveRating', side.provider.defRtg, shippedDef);
			pushShipped('netRating', side.provider.netRtg, shippedOff === null || shippedDef === null ? null : shippedOff - shippedDef);
			// The team-total minus player-sum gap is a team rebound, not a transform
			// error; it is reported so the possession difference has a named cause.
			for (const field of ['oreb', 'dreb', 'reb']) {
				if (side.provider[field] === null || side.production[field] === null) continue;
				const gap = side.provider[field] - side.production[field];
				reboundGap.compared += 1;
				reboundGap[field].sum += Math.abs(gap);
				reboundGap[field].max = Math.max(reboundGap[field].max, Math.abs(gap));
				if (Math.abs(gap) > 1e-9) reboundGap[field].nonzero += 1;
			}
		}
	}
	for (const field of ['oreb', 'dreb', 'reb']) {
		const entry = reboundGap[field];
		reboundGap[field] = {
			meanAbsoluteGap: reboundGap.compared ? entry.sum / (teamRows || 1) : null,
			maxAbsoluteGap: entry.max, teamRowsWithGap: entry.nonzero,
		};
	}
	const metrics = Object.fromEntries(TEAM_RATING_METRICS.filter((metric) => metric.providerField !== null)
		.map((metric) => [metric.key, { label: metric.label, providerField: metric.providerField, ...summarizeErrors(comparisons[metric.key]) }]));
	const shippedMetrics = Object.fromEntries(TEAM_RATING_METRICS.filter((metric) => metric.providerField !== null)
		.map((metric) => [metric.key, { label: metric.label, providerField: metric.providerField, ...summarizeErrors(shippedComparisons[metric.key]) }]));
	return {
		status: 'reported', league: 'BLEAGUE', season: path.basename(inputDirectory),
		source: 'official B.League full-game team summary rows in captured raw game responses',
		capturedGames: games.size, teamRows, rowsWithProvider, overtimeTeamRows, playTimeValues,
		providerScope: 'shared_game_estimate — one POSS value per game reused for both teams',
		providerPossScope: {
			...providerPossScope,
			note: 'the provider value has no team split; the game-average comparator is the like-for-like test',
		},
		shippedRowsMatched,
		sharedPossessionComparison: {
			production: summarizeErrors(sharedProductionPossessions),
			providerInput: summarizeErrors(sharedProviderInputPossessions),
			shipped: summarizeErrors(sharedShippedPossessions),
			note: 'provider POSS vs the average of both teams\' box estimates; the per-team comparison above is a team-split comparison against a game-shared value and overstates the residual',
		},
		providerInternal: {
			compared: providerInternal.length,
			maxAbsoluteError: providerInternal.length ? Math.max(...providerInternal.map((entry) => entry.absoluteError)) : null,
			failures: providerInternal.filter((entry) => entry.absoluteError > 1e-6),
			examples: providerInternal.slice(0, 2),
		},
		productionPossessions: summarizeErrors(productionPossessions),
		providerInputPossessions: summarizeErrors(providerInputPossessions),
		shippedPossessions: summarizeErrors(shippedPossessions),
		teamReboundGap: reboundGap,
		note: 'production team rows are the pre-transform player sums; shipped team rows are read from the local database and now carry the provider team totals and overtime-aware PlayTime',
		auditedMetrics: metrics,
		shippedMetrics,
		nonParityMetrics: TEAM_RATING_METRICS.filter((metric) => metric.providerField === null)
			.map((metric) => ({ key: metric.key, label: metric.label, reason: 'no provider publishes this team field in the inspected payloads' })),
	};
}

/** Opponent FIC40 is a team-context aggregate, not a provider-published field. */
export function auditOpponentFic40(analysisPlayers) {
	const byGame = new Map();
	for (const row of analysisPlayers) {
		if (!byGame.has(String(row.game_id))) byGame.set(String(row.game_id), []);
		byGame.get(String(row.game_id)).push(row);
	}
	let teamGamesCompared = 0, rosterPlayers = 0, eligiblePlayers = 0;
	const divergences = [];
	for (const rows of byGame.values()) {
		const teamIds = [...new Set(rows.map((row) => String(row.team_id)))];
		if (rows.length < 2 || teamIds.length !== 2) continue;
		teamGamesCompared += 1;
		for (const teamId of teamIds) {
			const opponents = rows.filter((row) => String(row.team_id) !== teamId);
			rosterPlayers += opponents.length;
			const eligible = opponents.map((row) => computePlayerFic40(buildMetricContext(row, null, null)))
				.filter((entry) => entry.value !== null && entry.minutes !== null && entry.minutes > 0);
			eligiblePlayers += eligible.length;
			if (eligible.length === 0) continue;
			const simpleMean = eligible.reduce((sum, entry) => sum + entry.value, 0) / eligible.length;
			const totalMinutes = eligible.reduce((sum, entry) => sum + entry.minutes, 0);
			const weightedMean = totalMinutes > 0 ? 40 * eligible.reduce((sum, entry) => sum + entry.fic, 0) / totalMinutes : null;
			if (weightedMean !== null) divergences.push(Math.abs(simpleMean - weightedMean));
		}
	}
	const sorted = [...divergences].sort((a, b) => a - b);
	return {
		definition: 'unweighted mean of eligible opposing players\' game FIC40 (opponent_roster_mean_fic40)',
		status: 'box_derived_only',
		teamGamesCompared, rosterPlayers, eligiblePlayers,
		coverage: rosterPlayers ? round(eligiblePlayers / rosterPlayers, 4) : null,
		unweightedVersusMinutesWeighted: {
			compared: sorted.length,
			meanAbsoluteDifference: sorted.length ? round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length, 4) : null,
			p95Difference: sorted.length ? round(sorted[Math.floor((sorted.length - 1) * 0.95)], 4) : null,
			maxDifference: sorted.length ? round(sorted.at(-1), 4) : null,
			note: 'the v1 aggregate is a roster mean, not a minutes-weighted mean; the two differ for bench-heavy rosters',
		},
	};
}

/** Team-rating coverage per league; only B.League has a provider-native comparator. */
export function auditTeamRatingCoverage({ players, teams }) {
	const analysisPlayers = players.filter((row) => !isNonPlayerSummaryRow(row));
	const { opponentByGameTeam, byGame } = opponentPairs(teams);
	const registered = TEAM_RATING_METRICS.filter((metric) => metric.key !== 'opponentFic40Context');
	const metrics = Object.fromEntries(registered.map((metric) => [metric.key,
		{ label: metric.label, eligibleTeamGames: 0, teamGames: 0, coverage: 0 }]));
	let capturedGames = 0, teamGames = 0, providerNativeRatingRows = 0;
	for (const [gameId, rows] of byGame) {
		if (rows.length !== 2 || new Set(rows.map((row) => String(row.team_id))).size !== 2) continue;
		capturedGames += 1;
		for (const team of rows) {
			teamGames += 1;
			if (team.provider_metrics !== null && team.provider_metrics !== undefined) providerNativeRatingRows += 1;
			const opponent = opponentByGameTeam.get(`${gameId}:${team.team_id}`) ?? null;
			for (const metric of registered) {
				if (computeTeamRating(metric.key, team, opponent).value !== null) metrics[metric.key].eligibleTeamGames += 1;
			}
		}
	}
	for (const entry of Object.values(metrics)) {
		entry.teamGames = teamGames;
		entry.coverage = teamGames ? round(entry.eligibleTeamGames / teamGames, 4) : null;
	}
	return {
		capturedGames, teamGames, providerNativeRatingRows,
		providerNativeRatingCoverage: teamGames ? round(providerNativeRatingRows / teamGames, 4) : null,
		metrics, opponentFic40: auditOpponentFic40(analysisPlayers),
	};
}

function loadLeagueRows(databasePath) {
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name)));
		const players = tables.has('player_game_stats') ? db.prepare('SELECT * FROM player_game_stats').all() : [];
		const teams = tables.has('team_game_stats') ? db.prepare('SELECT * FROM team_game_stats').all() : [];
		const playerColumns = tables.has('player_game_stats')
			? new Set(db.prepare('PRAGMA table_info(player_game_stats)').all().map((column) => String(column.name))) : new Set();
		// Play-by-play is optional: it exists to explain team totals that no player owns.
		// `TOUT*` is a team *time out* in this taxonomy, not a turnover, so turnovers use
		// `TO` only; `O`/`D` are offensive/defensive rebound events.
		const pbpEvents = tables.has('game_play_by_play')
			? db.prepare('SELECT game_id, team_id, event_type, player_id FROM game_play_by_play ORDER BY game_id, rowid').all()
				.map((row) => ({ gameId: String(row.game_id), teamId: row.team_id === null ? null : String(row.team_id), eventType: String(row.event_type).trim(), hasPlayer: row.player_id !== null }))
			: [];
		return { players, teams, playerColumns, pbpEvents };
	} finally {
		db.close();
	}
}

function opponentPairs(teamRows) {
	const byGame = new Map();
	for (const row of teamRows) byGame.set(String(row.game_id), [...(byGame.get(String(row.game_id)) || []), row]);
	const opponentByGameTeam = new Map();
	for (const [gameId, rows] of byGame) {
		if (rows.length !== 2) continue;
		if (!rows[0].team_id || !rows[1].team_id) continue;
		if (String(rows[0].team_id) === String(rows[1].team_id)) continue;
		opponentByGameTeam.set(`${gameId}:${rows[0].team_id}`, rows[1]);
		opponentByGameTeam.set(`${gameId}:${rows[1].team_id}`, rows[0]);
	}
	return { opponentByGameTeam, byGame };
}

/**
 * Coverage and denominator reconciliation per league for every registered metric.
 * `coverage` is eligible analysis rows / analysis player rows; the per-metric
 * blocker counts explain each unavailable row so an exclusion is never implied.
 */
export function auditLeagueCoverage({ players, teams, playerColumns, pbpEvents = [] }) {
	const analysisPlayers = players.filter((row) => !isNonPlayerSummaryRow(row));
	const teamsByGameTeam = new Map(teams.map((row) => [`${row.game_id}:${row.team_id}`, row]));
	const { opponentByGameTeam, byGame } = opponentPairs(teams);
	const zeroOrMissingMinuteRows = analysisPlayers.filter((row) => FIELD_LOOKUP.min(buildMetricContext(row, null, null)) === null).length;

	const playersByGameTeam = new Map();
	for (const row of analysisPlayers) {
		const key = `${row.game_id}:${row.team_id}`;
		if (!playersByGameTeam.has(key)) playersByGameTeam.set(key, []);
		playersByGameTeam.get(key).push(row);
	}

	// Overtime-aware team minutes. NBA and WNBA team rows already include overtime
	// (240/265/290 and 200/225/300); B.League carries the provider's `PlayTime`; and the
	// six leagues whose providers publish no team length derive it from the roster. Since
	// that derivation is shared with the adapters (`src/utils/teamMinutes.mjs`), the
	// derived value now equals the declared value on a correct row, and this audit's
	// derivation only still moves a denominator on rows loaded before the fix. Taking the
	// larger of the two never shrinks a denominator, so a missing roster row cannot reduce
	// it.
	const effectiveTeamMinutes = new Map();
	const resolvedTeamLengths = new Map();
	const declaredTeamMinuteValues = {};
	let teamGamesWithoutRoster = 0;
	for (const [gameId, rows] of byGame) {
		for (const teamRow of rows) {
			const key = `${gameId}:${teamRow.team_id}`;
			const declared = parseMinutes(teamRow.min);
			if (declared !== null) {
				const label = String(declared);
				declaredTeamMinuteValues[label] = (declaredTeamMinuteValues[label] || 0) + 1;
			}
			const roster = playersByGameTeam.get(key);
			if (!roster || roster.length === 0) { teamGamesWithoutRoster += 1; effectiveTeamMinutes.set(key, declared); continue; }
			const playerSum = roster.reduce((sum, row) => sum + (parseMinutes(row.min) ?? 0), 0);
			// The overtime rule lives in `src/utils/teamMinutes.mjs` and is shared with the
			// league adapters, so the audit cannot apply a different tolerance or a different
			// rounding than the transform that produced the row being audited.
			const teamLength = resolveTeamGameMinutes(declared, playerSum);
			resolvedTeamLengths.set(key, teamLength);
			effectiveTeamMinutes.set(key, teamLength.minutes);
		}
	}

	const metrics = {};
	for (const metric of DESCRIPTIVE_METRICS) {
		if (metric.status === 'specified_not_implemented' || metric.status === 'unavailable_source') {
			metrics[metric.key] = {
				label: metric.label, status: metric.status,
				eligibleRows: 0, analysisPlayerRows: analysisPlayers.length, coverage: 0,
				note: metric.status === 'unavailable_source'
					? 'no source field exists, so coverage is 0 by definition and the value must be reported unavailable'
					: 'no implementation exists, so no eligible-row coverage is claimed',
			};
			continue;
		}
		let eligibleRows = 0;
		const blockers = { missingTeamOrOpponentRow: 0, missingOrZeroMinutes: 0, missingInputs: 0, nonPositiveDenominator: 0 };
		for (const row of analysisPlayers) {
			const key = `${row.game_id}:${row.team_id}`;
			const team = teamsByGameTeam.get(key) ?? null;
			const opponent = opponentByGameTeam.get(key) ?? null;
			const context = buildMetricContext(row, team, opponent, effectiveTeamMinutes.get(key) ?? null);
			const { value, denominator } = computeMetric(metric.key, context);
			if (value !== null) { eligibleRows += 1; continue; }
			if (team === null || opponent === null) { blockers.missingTeamOrOpponentRow += 1; continue; }
			const needsMinutes = metric.requiredPlayerFields.includes('min') || metric.requiredTeamFields.includes('min');
			if (needsMinutes && (FIELD_LOOKUP.min(context) === null || (metric.requiredTeamFields.includes('min') && context.teamMinutes === null))) {
				blockers.missingOrZeroMinutes += 1;
				continue;
			}
			if (missingFieldsFor(metric, context).length > 0) { blockers.missingInputs += 1; continue; }
			if (denominator !== null && denominator <= 0) { blockers.nonPositiveDenominator += 1; continue; }
			blockers.nonPositiveDenominator += 1;
		}
		metrics[metric.key] = {
			label: metric.label, status: 'box_derived_only',
			eligibleRows, analysisPlayerRows: analysisPlayers.length,
			coverage: analysisPlayers.length ? round(eligibleRows / analysisPlayers.length, 4) : null,
			blockers,
		};
	}

	const teamGames = [...byGame.values()].filter((rows) => rows.length === 2 && new Set(rows.map((row) => String(row.team_id))).size === 2);

	// Player rebound rates are per-player shares, so a team's pooled share is a fraction
	// of five players' worth, not a team rate. The team totals legitimately exceed the
	// player sums because a "team rebound" has no player owner. The check is therefore
	// attribution, not rate comparison: does team total - player sum equal the count of
	// play-by-play rebound events that name a team but no player?
	// Only rebound and turnover events carry the unattributed totals; every other event
	// type is loaded so the row order stays intact. Event-type labels are trimmed
	// because the source pads some of them with trailing spaces, and leagues name the
	// same event differently: CBA posts `O`/`D`/`TO`, B.League posts `ORB`/`DRB`/
	// `TEAM_OREB`/`TEAM_DREB`/`TOV`. `TOUT` is a team time out, not a turnover, so the
	// tournament sets are exact rather than prefix matches.
	const OFFENSIVE_REBOUND_EVENTS = new Set(['O', 'ORB', 'TEAM_OREB']);
	const DEFENSIVE_REBOUND_EVENTS = new Set(['D', 'DRB', 'TEAM_DREB']);
	const TURNOVER_EVENTS = new Set(['TO', 'TOV', 'TEAM_TURNOVER']);
	const unattributedByTeamEvent = new Map();
	const eventKind = (eventType) => OFFENSIVE_REBOUND_EVENTS.has(eventType) ? 'O'
		: DEFENSIVE_REBOUND_EVENTS.has(eventType) ? 'D'
			: TURNOVER_EVENTS.has(eventType) ? 'TO' : null;
	for (const event of pbpEvents) {
		if (event.hasPlayer) continue;
		const kind = eventKind(event.eventType);
		if (kind === null) continue;
		const key = `${event.gameId}:${event.teamId}:${kind}`;
		unattributedByTeamEvent.set(key, (unattributedByTeamEvent.get(key) || 0) + 1);
	}
	const eventsSeen = pbpEvents.length;
	const gamesWithPbpRebounds = new Set(pbpEvents
		.filter((event) => OFFENSIVE_REBOUND_EVENTS.has(event.eventType) || DEFENSIVE_REBOUND_EVENTS.has(event.eventType))
		.map((event) => event.gameId));
	const attribution = {
		pbpEventsLoaded: eventsSeen,
		teamGamesWithPbpRebounds: 0, teamGamesWithPbpReboundsExact: 0,
		teamGamesWithoutPbpRebounds: 0, teamGamesWithoutPbpReboundsExact: 0,
		unattributedOffensiveRebounds: 0, unattributedDefensiveRebounds: 0, unattributedTeamTurnovers: 0,
		turnoverAttribution: { compared: 0, exact: 0, residual: 0 },
		residuals: [],
	};
	for (const [gameId, rows] of byGame) {
		if (rows.length !== 2 || new Set(rows.map((row) => String(row.team_id))).size !== 2) continue;
		for (const teamRow of rows) {
			const key = `${gameId}:${teamRow.team_id}`;
			const roster = playersByGameTeam.get(key) || [];
			if (roster.length === 0) continue;
			const playerSum = { oreb: 0, dreb: 0, tov: 0 };
			for (const row of roster) { playerSum.oreb += number(row.oreb) ?? 0; playerSum.dreb += number(row.dreb) ?? 0; playerSum.tov += number(row.tov) ?? 0; }
			const unattributedO = unattributedByTeamEvent.get(`${gameId}:${teamRow.team_id}:O`) || 0;
			const unattributedD = unattributedByTeamEvent.get(`${gameId}:${teamRow.team_id}:D`) || 0;
			const unattributedTo = unattributedByTeamEvent.get(`${gameId}:${teamRow.team_id}:TO`) || 0;
			const gapO = (number(teamRow.oreb) ?? 0) - playerSum.oreb;
			const gapD = (number(teamRow.dreb) ?? 0) - playerSum.dreb;
			attribution.unattributedOffensiveRebounds += unattributedO;
			attribution.unattributedDefensiveRebounds += unattributedD;
			attribution.unattributedTeamTurnovers += unattributedTo;
			const hasReboundEvents = gamesWithPbpRebounds.has(gameId);
			const bucket = hasReboundEvents ? 'teamGamesWithPbpRebounds' : 'teamGamesWithoutPbpRebounds';
			attribution[bucket] += 1;
			if (gapO === unattributedO && gapD === unattributedD) {
				attribution[hasReboundEvents ? 'teamGamesWithPbpReboundsExact' : 'teamGamesWithoutPbpReboundsExact'] += 1;
			} else if (attribution.residuals.length < 8) {
				attribution.residuals.push({ gameId, teamId: String(teamRow.team_id), hasReboundEvents, gapO, gapD, unattributedO, unattributedD });
			}
			attribution.turnoverAttribution.compared += 1;
			const gapTo = (number(teamRow.tov) ?? 0) - playerSum.tov;
			if (gapTo === unattributedTo) attribution.turnoverAttribution.exact += 1;
			else attribution.turnoverAttribution.residual += 1;
		}
	}

	// How much the derived overtime minutes actually move a published value.
	let rowsWhereDerivedMinutesChangeValue = 0;
	let overtimeTeamGames = 0;
	for (const teamLength of resolvedTeamLengths.values()) {
		if (teamLength.derived) overtimeTeamGames += 1;
	}
	for (const row of analysisPlayers) {
		const key = `${row.game_id}:${row.team_id}`;
		const team = teamsByGameTeam.get(key) ?? null;
		const opponent = opponentByGameTeam.get(key) ?? null;
		if (!team) continue;
		const declaredContext = buildMetricContext(row, team, opponent, null);
		const derivedContext = buildMetricContext(row, team, opponent, effectiveTeamMinutes.get(key) ?? null);
		for (const key2 of ['usageEstimate', 'offensiveReboundPercentage', 'defensiveReboundPercentage', 'totalReboundPercentage', 'assistPercentage', 'stealPercentage', 'blockPercentage']) {
			const a = computeMetric(key2, declaredContext).value;
			const b = computeMetric(key2, derivedContext).value;
			if (a !== null && b !== null && Math.abs(a - b) > 1e-9) { rowsWhereDerivedMinutesChangeValue += 1; break; }
		}
	}

	// The normalized team row is now the official provider total, so a team count above the
	// player sum is expected (team rebounds and team turnovers have no player owner) and a
	// count below it is the defect signal. Both are reported separately instead of being
	// collapsed into one "mismatch" counter that cannot distinguish the two.
	const sourceReconciliationFields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov'];
	const reconciled = Object.fromEntries(sourceReconciliationFields.map((field) =>
		[field, { compared: 0, exact: 0, teamLevelResidual: 0, teamValueBelowPlayerSum: 0, explainedByUnattributedEvents: null }]));
	for (const [gameId, rows] of byGame) {
		if (rows.length !== 2 || new Set(rows.map((row) => String(row.team_id))).size !== 2) continue;
		for (const teamRow of rows) {
			const gamePlayerRows = playersByGameTeam.get(`${gameId}:${teamRow.team_id}`) || [];
			if (gamePlayerRows.length === 0) continue;
			for (const field of sourceReconciliationFields) {
				const teamValue = number(teamRow[field]);
				if (teamValue === null) continue;
				const playerSum = gamePlayerRows.reduce((sum, row) => sum + (number(row[field]) ?? 0), 0);
				reconciled[field].compared += 1;
				if (Math.abs(playerSum - teamValue) <= 1e-9) reconciled[field].exact += 1;
				else if (teamValue > playerSum) reconciled[field].teamLevelResidual += 1;
				else reconciled[field].teamValueBelowPlayerSum += 1;
			}
		}
	}
	// After the transform carries the roster-derived length, the declared values are the
	// evidence that the length is real. A league's modal declared length is its regulation
	// length (the provider vocabulary differs: `"200:00"`, `"200"`, `240`), so any team row
	// above it is an extended game. This check reads the published rows only; it never
	// derives a value and therefore cannot launder the pre-fix state.
	const declaredCounts = Object.entries(declaredTeamMinuteValues).sort((a, b) => b[1] - a[1]);
	const regulationDeclaredTeamMinutes = declaredCounts.length > 0 ? Number(declaredCounts[0][0]) : null;
	const teamGamesWithExtendedMinutes = regulationDeclaredTeamMinutes === null ? 0 : declaredCounts
		.filter(([label]) => Number(label) > regulationDeclaredTeamMinutes + 0.5)
		.reduce((sum, [, count]) => sum + count, 0);
	// Minutes: the team row is authoritative only where the league already includes
	// overtime in it. The buckets separate display rounding from extra periods.
	const minutesReconciliation = {
		compared: 0, maxAbsoluteMinutesError: 0, declaredTeamMinuteValues,
		teamGamesWithoutRoster, overtimeTeamGames, rowsWhereDerivedMinutesChangeValue,
		regulationDeclaredTeamMinutes, teamGamesWithExtendedMinutes,
		buckets: { exact: 0, withinOneSecond: 0, withinOneMinute: 0, withinFiveMinutes: 0, overFiveMinutes: 0 },
		unparseableTeamRows: 0, largeResiduals: [],
	};
	for (const [gameId, rows] of byGame) {
		if (rows.length !== 2 || new Set(rows.map((row) => String(row.team_id))).size !== 2) continue;
		for (const teamRow of rows) {
			const teamMinutes = parseMinutes(teamRow.min);
			if (teamMinutes === null || teamMinutes <= 0) { minutesReconciliation.unparseableTeamRows += 1; continue; }
			const gamePlayerRows = playersByGameTeam.get(`${gameId}:${teamRow.team_id}`) || [];
			if (gamePlayerRows.length === 0) continue;
			const playerMinutes = gamePlayerRows.reduce((sum, row) => sum + (parseMinutes(row.min) ?? 0), 0);
			const error = Math.abs(playerMinutes - teamMinutes);
			minutesReconciliation.compared += 1;
			minutesReconciliation.buckets[minuteErrorBucket(error)] += 1;
			minutesReconciliation.maxAbsoluteMinutesError = Math.max(minutesReconciliation.maxAbsoluteMinutesError, error);
			if (error > 0.5) {
				minutesReconciliation.largeResiduals.push({ gameId, teamId: String(teamRow.team_id), teamMinutes: round(teamMinutes, 4), playerMinutesSum: round(playerMinutes, 4), absoluteError: round(error, 4), rosterRows: gamePlayerRows.length });
			}
		}
	}
	minutesReconciliation.largeResiduals = minutesReconciliation.largeResiduals.slice(-10);
	reconciled.oreb.explainedByUnattributedEvents = attribution.unattributedOffensiveRebounds;
	reconciled.dreb.explainedByUnattributedEvents = attribution.unattributedDefensiveRebounds;
	reconciled.tov.explainedByUnattributedEvents = attribution.unattributedTeamTurnovers;
	return {
		analysisPlayerRows: analysisPlayers.length,
		zeroOrMissingMinuteRows,
		metrics,
		teamRatings: auditTeamRatingCoverage({ players, teams }),
		teamReboundAndTurnoverAttribution: attribution,
		minutesReconciliation,
		playerToTeamSourceReconciliation: reconciled,
		technicalFoulColumnPresent: playerColumns.has('tech') || playerColumns.has('technical_fouls'),
	};
}

export function auditDescriptiveMetrics({
	providerDirectory = DEFAULT_PROVIDER_DIRECTORY, sqlDirectory = DEFAULT_SQL_DIRECTORY,
} = {}) {
	const formulaSelfCheck = runFormulaSelfCheck();
	const fic40SelfCheck = runFic40SelfCheck();
	const providerParity = auditProviderParity(providerDirectory);
	// The shipped team rows are what the transform now writes: official provider totals plus
	// the real game length. Read them from the local database so the audit measures the
	// pipeline output instead of re-deriving it from raw player rows.
	const bleagueDatabasePath = path.join(sqlDirectory, DATABASES.BLEAGUE);
	const shippedTeamRows = fs.existsSync(bleagueDatabasePath)
		? loadLeagueRows(bleagueDatabasePath).teams.filter((row) => row.season !== undefined && String(row.season) === path.basename(providerDirectory))
		: [];
	const teamRatingProviderParity = auditTeamRatingProviderParity(providerDirectory, { shippedTeamRows });
	const coverage = {};
	for (const [league, file] of Object.entries(DATABASES)) {
		const databasePath = path.join(sqlDirectory, file);
		if (!fs.existsSync(databasePath)) { coverage[league] = { error: `missing database ${file}` }; continue; }
		coverage[league] = { database: file, ...auditLeagueCoverage(loadLeagueRows(databasePath)) };
	}
	// A metric status is only promoted to provider parity when every published-field
	// comparison holds within the 0.0001 tolerance the shipped rounding implies.
	for (const metric of DESCRIPTIVE_METRICS) {
		if (metric.providerField === null) {
			// No provider publishes the field in any inspected payload, so the strongest
			// evidence available is spec conformance plus the denominator coherence check.
			continue;
		}
		const comparison = providerParity.auditedMetrics[metric.key];
		const exact = comparison && comparison.compared > 0
			&& comparison.within0_0001 / comparison.compared === 1;
		metric.status = exact ? 'provider_parity' : 'box_derived_only';
	}
	// Team ratings are the first metrics with a provider comparator that is not a
	// copy of the box formula. A measured disagreement is a distinct status: the
	// provider publishes the field, but the box estimate does not reproduce it.
	for (const metric of TEAM_RATING_METRICS) {
		if (metric.providerField === null) continue;
		const comparison = teamRatingProviderParity.auditedMetrics[metric.key];
		const exact = comparison && comparison.compared > 0
			&& comparison.within0_0001 / comparison.compared === 1;
		metric.status = !comparison || comparison.compared === 0
			? 'box_derived_only' : exact ? 'provider_parity' : 'provider_comparator_mismatch';
	}
	return {
		auditVersion: 'descriptive-metric-acceptance-v1',
		generatedAt: new Date().toISOString(),
		providerDirectory: displayPath(providerDirectory), sqlDirectory: displayPath(sqlDirectory),
		formulaVersions: FORMULA_VERSIONS,
		formulaSelfCheck, fic40SelfCheck,
		metricMatrix: DESCRIPTIVE_METRICS.map((metric) => ({
			key: metric.key, label: metric.label, apiField: metric.apiField,
			formulaVersion: metric.formulaVersion, formula: metric.formula, scale: metric.scale,
			requiredPlayerFields: metric.requiredPlayerFields, requiredTeamFields: metric.requiredTeamFields,
			requiredOpponentFields: metric.requiredOpponentFields, denominator: metric.denominator,
			minuteConvention: metric.minuteConvention, providerField: metric.providerField,
			nullPolicy: metric.nullPolicy, exclusions: metric.exclusions, status: metric.status,
		})),
		providerParity,
		teamRatingProviderParity,
		teamRatingMatrix: TEAM_RATING_METRICS.map((metric) => ({
			key: metric.key, label: metric.label, apiField: metric.apiField,
			formulaVersion: metric.formulaVersion, formula: metric.formula, scale: metric.scale,
			requiredTeamFields: metric.requiredTeamFields, requiredOpponentFields: metric.requiredOpponentFields,
			denominator: metric.denominator, minuteConvention: metric.minuteConvention,
			providerField: metric.providerField, nullPolicy: metric.nullPolicy,
			exclusions: metric.exclusions, status: metric.status,
		})),
		coverage,
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const options = {};
	for (let index = 0; index < process.argv.length; index += 1) {
		const argument = process.argv[index];
		if (argument === '--provider-dir' && process.argv[index + 1]) options.providerDirectory = path.resolve(process.argv[index + 1]);
		if (argument === '--sql-dir' && process.argv[index + 1]) options.sqlDirectory = path.resolve(process.argv[index + 1]);
	}
	const result = auditDescriptiveMetrics(options);
	const outIndex = process.argv.indexOf('--out');
	if (outIndex !== -1 && process.argv[outIndex + 1]) {
		const outPath = path.resolve(process.argv[outIndex + 1]);
		fs.mkdirSync(path.dirname(outPath), { recursive: true });
		fs.writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);
		console.log(`wrote ${outPath}`);
	} else {
		console.log(JSON.stringify(result, null, 2));
	}
}
