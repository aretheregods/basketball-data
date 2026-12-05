#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * @description Derives each game's pace from its stint live time and possession
 * count, then measures that estimate against the shipped box pace. The six
 * leagues whose team rows carry no provider pace are the only inputs. This is a
 * read-only agreement audit: it does not replace the box estimate, and a mismatch
 * is reported rather than tuned away.
 */

const root = path.resolve(import.meta.dirname, '..');
const reportArgIndex = process.argv.indexOf('--report');
const write = process.argv.includes('--write');
const reportArg = reportArgIndex >= 0 ? process.argv[reportArgIndex + 1] : undefined;
const reportPath = path.resolve(
  reportArg ?? path.join(root, '..', 'docs/analysis-audits/pbp-pace-2026-12-05.json'),
);

const LEAGUES = [
  { league: 'EuroLeague', file: 'EUROLEAGUE.sqlite', gameLengthMinutes: 40 },
  { league: 'EuroCup', file: 'EUROCUP.sqlite', gameLengthMinutes: 40 },
  { league: 'BNXT', file: 'BNXT.sqlite', gameLengthMinutes: 40 },
  { league: 'NBL', file: 'NBL.sqlite', gameLengthMinutes: 40 },
  { league: 'Korisliiga', file: 'KORISLIIGA.sqlite', gameLengthMinutes: 40 },
  { league: 'CBA', file: 'CBA.sqlite', gameLengthMinutes: 40 },
];

const FINAL_STATES = "('final','post','complete','completed')";

/**
 * @description Parses a `M:SS` clock into decimal minutes.
 * @param {string | null} value - Clock value from a team row.
 * @returns {number | null} Decimal minutes, or null when invalid.
 */
function parseMinutes(value) {
  if (value === null || value === undefined) return null;
  const match = /^(\d+):([0-5]\d)(?:\.\d+)?$/.exec(String(value).trim());
  if (!match) return null;
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  return Number.isFinite(minutes) && Number.isFinite(seconds) ? minutes + seconds / 60 : null;
}

/**
 * @description Estimates one team's pace from its own box counts and minutes.
 * @param {{fga: number | null, oreb: number | null, tov: number | null, fta: number | null, min: string | null}} row - Team row.
 * @param {number} gameLengthMinutes - Documented game length.
 * @returns {number | null} Possessions per game length, or null when unusable.
 */
function teamBoxPace(row, gameLengthMinutes) {
  const counts = [row.fga, row.oreb, row.tov, row.fta].map((value) => (value === null ? null : Number(value)));
  if (counts.some((value) => value === null || !Number.isFinite(value))) return null;
  const [fga, oreb, tov, fta] = counts;
  const minutes = parseMinutes(row.min);
  if (minutes === null || minutes <= 0) return null;
  const gameMinutes = minutes / 5;
  const possessions = fga - oreb + tov + 0.44 * fta;
  return possessions > 0 ? (possessions / gameMinutes) * gameLengthMinutes : null;
}

/**
 * @description Derives a game's pace from its stints' live time and possessions.
 * @param {Array<{duration_seconds: number | null, possessions: number | null}>} stints - Stint rows.
 * @param {number} gameLengthMinutes - Documented game length.
 * @param {number} minimumCoverage - Required live seconds as a share of the game length.
 * @returns {{value: number, liveSeconds: number, coverage: number, possessions: number} | null} Live-time pace.
 */
function pbpPace(stints, gameLengthMinutes, minimumCoverage = 0.95) {
  let liveSeconds = 0;
  let possessions = 0;
  for (const stint of stints) {
    const seconds = stint.duration_seconds === null ? null : Number(stint.duration_seconds);
    const count = stint.possessions === null ? null : Number(stint.possessions);
    if (seconds === null || count === null || !Number.isFinite(seconds) || !Number.isFinite(count)) return null;
    if (seconds < 0 || count < 0) return null;
    // Zero-duration substitution intervals are not live exposure.
    if (seconds === 0) continue;
    liveSeconds += seconds;
    possessions += count;
  }
  if (liveSeconds <= 0 || possessions <= 0) return null;
  const coverage = liveSeconds / (gameLengthMinutes * 60);
  if (coverage < minimumCoverage) return null;
  return {
    value: (possessions / 2) / (liveSeconds / 60) * gameLengthMinutes,
    liveSeconds,
    coverage,
    possessions,
  };
}

/**
 * @description Returns an inclusive percentile of an ascending numeric array.
 * @param {number[]} sorted - Ascending values.
 * @param {number} fraction - Percentile between 0 and 1.
 * @returns {number | null} Percentile, or null for an empty array.
 */
function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return Number(sorted[index].toFixed(4));
}

/**
 * @description Reports where live-time pace disagrees most with box pace.
 * @param {Array<{gameId: string, date: string | null, boxPace: number, pbpPace: number, difference: number, liveSeconds: number, liveCoverage: number, stints: number}>} comparisons - Matched games.
 * @returns {Record<string, unknown>} Top disagreements and live-coverage bands.
 */
function summarizeDisagreements(comparisons) {
  const threshold = 2;
  const sorted = [...comparisons].sort((a, b) => b.difference - a.difference);
  const bands = [
    { label: 'under_100_percent', test: (value) => value < 1.0 },
    { label: '100_to_105_percent', test: (value) => value >= 1.0 && value < 1.05 },
    { label: '105_percent_and_over', test: (value) => value >= 1.05 },
  ];
  const mean = (values) => values.length
    ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4))
    : null;
  return {
    threshold,
    gamesOverThreshold: comparisons.filter((row) => row.difference > threshold).length,
    shareOverThreshold: comparisons.length
      ? Number((comparisons.filter((row) => row.difference > threshold).length / comparisons.length).toFixed(4))
      : null,
    top: sorted.slice(0, 10),
    byLiveCoverage: bands.map((band) => {
      const rows = comparisons.filter((row) => band.test(row.liveCoverage));
      const values = rows.map((row) => row.difference).sort((a, b) => a - b);
      return {
        band: band.label,
        games: rows.length,
        meanAbsoluteDifference: mean(values),
        p95AbsoluteDifference: percentile(values, 0.95),
        maxAbsoluteDifference: values.length ? values.at(-1) : null,
      };
    }),
  };
}

/**
 * @description Converts a clock string to elapsed seconds remaining.
 * @param {string | null} clock - Clock in MM:SS form.
 * @returns {number | null} Seconds remaining, or null.
 */
function clockSeconds(clock) {
  if (typeof clock !== 'string' || !clock.includes(':')) return null;
  const [minutes, seconds] = clock.split(':').map(Number);
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  return minutes * 60 + seconds;
}

/**
 * @description Measures stint overlap and period-time overflow for one game.
 *
 * Stints are intervals over a period. Two intervals overlap when a later-starting
 * stint ends before an earlier-starting stint ends. A period whose stints add up
 * to more than its documented length has duplicated or overlapping live time.
 * @param {Array<{period: number, start_clock: string | null, end_clock: string | null, duration_seconds: number | null}>} stints - Stint rows.
 * @param {number} gameLengthMinutes - Documented period length in minutes.
 * @returns {Record<string, unknown>} Overlap count, overflowing periods and by-period seconds.
 */
function stintDiagnostics(stints, gameLengthMinutes) {
  const byPeriod = new Map();
  for (const stint of stints) {
    const key = Number(stint.period);
    if (!byPeriod.has(key)) byPeriod.set(key, []);
    byPeriod.get(key).push(stint);
  }
  let overlappingStints = 0;
  const periodSeconds = {};
  const periodsOverLength = [];
  // These leagues play four periods, so a single period cannot exceed a
  // quarter of the documented game length. Comparing against the full game
  // length would hide the exact overflow this diagnosis is looking for.
  const limit = (gameLengthMinutes / 4) * 60 + 1;
  for (const [period, rows] of [...byPeriod.entries()].sort((a, b) => a[0] - b[0])) {
    const seconds = rows.reduce((sum, row) => sum + (Number(row.duration_seconds) || 0), 0);
    periodSeconds[period] = Number(seconds.toFixed(2));
    if (seconds > limit) periodsOverLength.push(period);
    for (let i = 0; i < rows.length; i += 1) {
      for (let j = i + 1; j < rows.length; j += 1) {
        const a = rows[i];
        const b = rows[j];
        const aStart = clockSeconds(a.start_clock);
        const aEnd = clockSeconds(a.end_clock);
        const bStart = clockSeconds(b.start_clock);
        const bEnd = clockSeconds(b.end_clock);
        if (aStart === null || aEnd === null || bStart === null || bEnd === null) continue;
        if (Math.min(aStart, bStart) > Math.max(aEnd, bEnd)) overlappingStints += 1;
      }
    }
  }
  return {
    overlappingStints,
    periodsOverLength,
    periodSeconds,
    periodTimeOverflow: periodsOverLength.length > 0,
  };
}

/**
 * @description Finds a visible cause for one large pace disagreement.
 * @param {import('node:sqlite').DatabaseSync} db - League database.
 * @param {string} gameId - Game identifier.
 * @param {Array<{duration_seconds: number | null, possessions: number | null}>} stints - Stint rows.
 * @param {number} gameLengthMinutes - Documented period length in minutes.
 * @returns {Record<string, unknown>} Diagnosis and its evidence.
 */
function diagnoseGame(db, gameId, stints, gameLengthMinutes) {
  const diag = stintDiagnostics(stints, gameLengthMinutes);
  const events = db.prepare(
    `SELECT COUNT(*) AS total, COUNT(DISTINCT event_type || '|' || COALESCE(sub_type,'') || '|' || COALESCE(clock,'') || '|' || COALESCE(player_id,'') || '|' || COALESCE(description,'') || '|' || COALESCE(home_score,'') || '|' || COALESCE(away_score,'')) AS distinct_rows FROM game_play_by_play WHERE game_id=?`,
  ).get(gameId);
  const total = Number(events?.total ?? 0);
  const distinct = Number(events?.distinct_rows ?? 0);
  const duplicateShare = total ? Number(((total - distinct) / total).toFixed(4)) : 0;
  let diagnosis = 'possession_estimate_mismatch';
  if (duplicateShare > 0.02) diagnosis = 'duplicate_play_by_play_events';
  else if (diag.periodTimeOverflow) diagnosis = 'stint_period_time_overflow';
  else if (diag.overlappingStints > 0) diagnosis = 'overlapping_stints';
  return {
    diagnosis,
    duplicatePbpEventShare: duplicateShare,
    pbpEvents: total,
    distinctPbpEvents: distinct,
    overlappingStints: diag.overlappingStints,
    periodsOverLength: diag.periodsOverLength,
    periodSeconds: diag.periodSeconds,
  };
}

/**
 * @description Reads one league's completed games and measures live-time pace against box pace.
 * @param {{league: string, file: string, gameLengthMinutes: number}} league - League source.
 * @returns {Record<string, unknown>} League result.
 */
function auditLeague(league) {
  const db = new DatabaseSync(path.join(root, 'data/SQL', league.file), { readOnly: true });
  const finalGames = db.prepare(
    `SELECT id, scheduled_start FROM games WHERE LOWER(COALESCE(game_state,'')) IN ${FINAL_STATES}`,
  ).all();
  const stintColumns = new Set(db.prepare('PRAGMA table_info(game_stints)').all().map((column) => column.name));
  const hasSource = stintColumns.has('possession_source');
  const sources = new Map();
  const boxPaces = [];
  const pbpPaces = [];
  const differences = [];
  let gamesWithStints = 0;
  let liveCoveragePassed = 0;
  let missingStintInputs = 0;
  let shortLiveTime = 0;
  let noTeamRows = 0;
  let boxUnavailable = 0;
  const comparisons = [];
  const diagnoses = new Map();

  for (const game of finalGames) {
    const stints = db.prepare(
      'SELECT duration_seconds, possessions, period, start_clock, end_clock' + (hasSource ? ', possession_source' : '') + ' FROM game_stints WHERE game_id=?',
    ).all(game.id);
    if (stints.length === 0) continue;
    gamesWithStints += 1;
    if (hasSource) {
      for (const stint of stints) {
        const source = stint.possession_source ?? 'unspecified';
        sources.set(source, (sources.get(source) ?? 0) + 1);
      }
    }
    const live = pbpPace(stints, league.gameLengthMinutes);
    if (live === null) {
      const hasMissing = stints.some((stint) => stint.duration_seconds === null || stint.possessions === null);
      if (hasMissing) missingStintInputs += 1;
      else shortLiveTime += 1;
      continue;
    }
    liveCoveragePassed += 1;
    const teamRows = db.prepare('SELECT fga,oreb,tov,fta,min FROM team_game_stats WHERE game_id=?').all(game.id);
    const paces = teamRows.map((row) => teamBoxPace(row, league.gameLengthMinutes))
      .filter((value) => value !== null);
    if (teamRows.length < 2 || paces.length === 0) {
      noTeamRows += 1;
      continue;
    }
    const box = paces.reduce((sum, value) => sum + value, 0) / paces.length;
    boxPaces.push(box);
    pbpPaces.push(live.value);
    differences.push(Math.abs(live.value - box));
    const difference = Math.abs(live.value - box);
    const row = {
      gameId: game.id, date: game.scheduled_start ?? null,
      boxPace: Number(box.toFixed(4)), pbpPace: Number(live.value.toFixed(4)),
      difference: Number(difference.toFixed(4)),
      liveSeconds: Number(live.liveSeconds.toFixed(2)),
      liveCoverage: Number(live.coverage.toFixed(4)),
      stints: stints.length,
    };
    if (box > 0 && difference / box > 0.25) {
      const diagnosis = diagnoseGame(db, game.id, stints, league.gameLengthMinutes);
      Object.assign(row, diagnosis);
      diagnoses.set(diagnosis.diagnosis, (diagnoses.get(diagnosis.diagnosis) ?? 0) + 1);
    }
    comparisons.push(row);
    if (!Number.isFinite(box)) boxUnavailable += 1;
  }

  const sorted = [...differences].sort((a, b) => a - b);
  const mean = (values) => values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : null;
  const signed = boxPaces.map((box, index) => pbpPaces[index] - box);
  const boxMean = mean(boxPaces);
  const pbpMean = mean(pbpPaces);
  return {
    league: league.league,
    file: league.file,
    gameLengthMinutes: league.gameLengthMinutes,
    finalGames: finalGames.length,
    gamesWithStints,
    stints: db.prepare('SELECT COUNT(*) AS count FROM game_stints').get().count,
    possessionSources: Object.fromEntries([...sources.entries()].sort()),
    coverage: {
      liveCoveragePassed,
      liveCoveragePassedShare: gamesWithStints > 0
        ? Number((liveCoveragePassed / gamesWithStints).toFixed(4)) : null,
      missingStintInputs,
      shortLiveTime,
      noTeamRows,
    },
    disagreement: summarizeDisagreements(comparisons),
    largeDisagreementCauses: Object.fromEntries([...diagnoses.entries()].sort()),
    agreement: differences.length === 0 ? null : {
      games: differences.length,
      boxPaceMean: Number(boxMean.toFixed(4)),
      pbpPaceMean: Number(pbpMean.toFixed(4)),
      meanAbsoluteDifference: Number(mean(differences).toFixed(4)),
      p95AbsoluteDifference: percentile(sorted, 0.95),
      biasPbpMinusBox: Number(mean(signed).toFixed(4)),
      withinOne: differences.filter((value) => value <= 1).length,
      withinTwo: differences.filter((value) => value <= 2).length,
      exactHalf: differences.filter((value) => value <= 0.5).length,
      boxUnavailable,
    },
  };
}

const results = LEAGUES.map((league) => {
  try {
    return auditLeague(league);
  } catch (error) {
    return { league: league.league, file: league.file, error: error instanceof Error ? error.message : String(error) };
  }
});

const report = {
  version: 'pbp-live-time-pace-audit-v1',
  generatedAt: new Date().toISOString(),
  method: 'For each completed game, sum stint duration_seconds and possessions, skip zero-duration intervals, require at least 95% of the documented game length as live exposure, and compute (possessions / 2) / (liveSeconds / 60) * gameLengthMinutes. Compare that with the mean of the two team rows\' box pace (FGA - OREB + TOV + 0.44 * FTA) / minutes * gameLengthMinutes; report the largest disagreements and their live-coverage bands as validation, not as a replacement.',
  caveat: 'The stint possession count is the transformer\'s game possession estimate, not a provider-measured pace field for these six leagues. Agreement with the box estimate does not validate either one as provider parity.',
  leagues: results,
};

if (write) {
  if (fs.existsSync(reportPath)) {
    console.error(`Refusing to overwrite ${reportPath}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  console.log(`Wrote ${path.relative(process.cwd(), reportPath)}`);
}
for (const result of results) {
  if ('error' in result) console.log(result.league, 'ERROR', result.error);
  else console.log(result.league, JSON.stringify({
    gamesWithStints: result.gamesWithStints,
    passed: result.coverage.liveCoveragePassed,
    agreement: result.agreement,
  }));
}
