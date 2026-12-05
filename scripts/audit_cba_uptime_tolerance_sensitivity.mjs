#!/usr/bin/env node
// Read-only sensitivity probe: do the 109 unresolved CBA period-start games become
// unique under a wider plus-minus tolerance?
//
// The production transformer fixes `CBA_PLUS_MINUS_TOLERANCE = 2` points and a 5-second
// upTime tolerance. This script does not change either: it re-runs the exact production
// resolver on the same prepared evidence with a wider point tolerance only, and reports how
// many of the `unresolvedBoxUpTimeTargets` games then admit exactly one period-start five.
// Widening a tolerance can also admit competing fives, so a game that stays unresolved at a
// wider tolerance is left as unresolved rather than assumed to be a near miss.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
	classifyCbaExposureGame,
	collectCbaExposureGames,
} from './audit_cba_exposure_gap_split.mjs';
import { resolveCbaPeriodStartLineups } from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';

/** Production plus-minus tolerance, in points (`CBA_PLUS_MINUS_TOLERANCE`). */
const PRODUCTION_TOLERANCE = 2;
/** Production upTime tolerance, in seconds (`CBA_UP_TIME_TOLERANCE_SECONDS`). */
const PRODUCTION_SECONDS_TOLERANCE = 5;
/** Wider point tolerances probed, including the production value. */
const TOLERANCES = [1, 2, 3, 4, 5, 6];

/**
 * @description Re-runs the production resolver on one prepared game at one point tolerance.
 * @param {Record<string, any>} evidence - Row from `prepareCbaExposureGame`.
 * @param {number} points - Plus-minus tolerance in points.
 * @returns {boolean} Whether exactly one assignment across all periods remains
 */
function resolvesAt(evidence, points) {
	if (!evidence.resolveInput) return false;
	return Boolean(resolveCbaPeriodStartLineups({
		...evidence.resolveInput,
		tolerances: { seconds: PRODUCTION_SECONDS_TOLERANCE, points },
	}));
}

/**
 * @description Probes the unresolved upTime-target games per season at wider point tolerances.
 * @param {DatabaseSync} db - Open read-only CBA archive.
 * @param {string} season - Catalog season to inspect.
 * @param {string} rawDirectory - Immutable raw PBP capture directory.
 * @returns {Record<string, unknown>} Sensitivity counts and newly resolved games
 */
export function auditCbaUpTimeToleranceSensitivity(db, season, rawDirectory) {
	const evidence = collectCbaExposureGames(db, season, rawDirectory);
	const subjects = evidence.prepared.filter((game) =>
		game.coverage !== null && game.coverage < evidence.minimumCoverage
		&& classifyCbaExposureGame(game) === 'unresolvedBoxUpTimeTargets');
	const byTolerance = Object.fromEntries(TOLERANCES.map((points) => [String(points), 0]));
	/** @type {Array<{gameId: string, firstTolerance: number, coverage: number, fiveSeconds: number}>} */
	const newlyResolved = [];
	let stillUnresolved = 0;
	for (const game of subjects) {
		let firstTolerance = null;
		for (const points of TOLERANCES) {
			if (!resolvesAt(game, points)) continue;
			byTolerance[String(points)] += 1;
			if (firstTolerance === null) firstTolerance = points;
		}
		if (firstTolerance === null) stillUnresolved += 1;
		else newlyResolved.push({
			gameId: game.gameId,
			firstTolerance,
			coverage: Number(game.coverage.toFixed(6)),
			fiveSeconds: Number(game.fiveSeconds.toFixed(2)),
		});
	}
	const productionUnique = byTolerance[String(PRODUCTION_TOLERANCE)];
	if (productionUnique !== 0) {
		throw new Error(`Expected no unique games at the production tolerance, got ${productionUnique}`);
	}
	return {
		auditVersion: 'cba-uptime-tolerance-sensitivity-v1',
		season,
		productionTolerancePoints: PRODUCTION_TOLERANCE,
		productionToleranceSeconds: PRODUCTION_SECONDS_TOLERANCE,
		subjects: subjects.length,
		uniqueByTolerance: byTolerance,
		newlyResolved: newlyResolved.sort((a, b) => a.firstTolerance - b.firstTolerance || a.gameId.localeCompare(b.gameId)),
		newlyResolvedCount: newlyResolved.length,
		stillUnresolved,
	};
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const repositoryRoot = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(repositoryRoot, 'data/SQL/CBA.sqlite'));
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const seasons = process.argv[3] ? process.argv[3].split(',') : ['2025', '2026'];
		const results = seasons.map((season) => auditCbaUpTimeToleranceSensitivity(
			db, season, path.join(repositoryRoot, `data/raw/cba/pbp/${season}`),
		));
		console.log(JSON.stringify({
			generatedAt: new Date().toISOString(),
			database: path.relative(repositoryRoot, databasePath),
			seasons: results,
		}, null, 2));
	} finally {
		db.close();
	}
}
