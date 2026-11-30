#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { sortActionsChronologically } from '../src/scrapers/nbl/pbp/NblPbpTransformer.mjs';

const REVIEW_FIELDS = {
  possessionStarts: 'Reviewer: mark each true possession start and team of control using source-native evidence; distinguish possession state updates from new possessions.',
  disagreementCause: 'Reviewer: classify disagreement cause (correction/order, repeated state, FT sequence, offensive rebound, period transition, other, unresolved).',
  referenceEvidence: 'Reviewer: identify source-native video/report/rule evidence used; do not use box proxy as truth.',
};

function actionSummary(action, index) {
  return {
    rawArrayIndex: index,
    actionId: action.action_id ?? null,
    period: action.period ?? null,
    clock: action.clock ?? null,
    actionType: action.action_type ?? null,
    subtype: action.sub_type ?? null,
    readable: action.readable_action_type ?? null,
    systemType: action.system_action_type ?? null,
    teamId: action.team?.id ?? action.team ?? null,
    teamName: action.team?.name ?? null,
    personId: action.personId ?? action.player?.id ?? null,
    playerName: action.player?.full_name ?? null,
    success: typeof action.success === 'boolean' ? action.success : null,
    score1: action.score_1 ?? null,
    score2: action.score_2 ?? null,
    timestamp: action.timestamp ?? null,
  };
}

function locatePayload(root, season, gameId) {
  const paths = [path.join(root, 'pbp', season, `${gameId}.json`), path.join(root, season, `${gameId}.json`)];
  return paths.find(candidate => fs.existsSync(candidate)) ?? null;
}

function categoryFor(action, actions, index) {
  const type = String(action.action_type ?? '').toLowerCase();
  const subtype = String(action.sub_type ?? '').toLowerCase();
  const period = Number(action.period ?? 0);
  if (type === 'jumpball') return ['jump_ball', 'jump-ball result'];
  if (['2pt', '3pt'].includes(type) && action.success === true) return ['made_shot', 'made field goal and following control state'];
  if (['2pt', '3pt'].includes(type) && action.success === false) {
    const next = actions.slice(index + 1, index + 7).find(row => String(row.action_type ?? '').toLowerCase() === 'rebound');
    if (next && String(next.sub_type ?? '').toLowerCase() === 'offensive') return ['miss_offensive_rebound', 'miss followed by offensive rebound'];
  }
  if (type === 'rebound' && subtype === 'defensive') return ['defensive_rebound', 'defensive rebound and control change'];
  if (type === 'turnover') return ['turnover', 'turnover and control change'];
  if (type === 'freethrow') return ['free_throw', 'free-throw sequence; determine whether control changes after final attempt'];
  if (type === 'period' && ['start', 'end', 'confirmed', 'complete'].includes(subtype)) {
    if (period > 4 && subtype === 'start') return ['overtime_start', 'overtime period boundary'];
    return ['period_boundary', 'period start/end or completion'];
  }
  return null;
}

function selectCases(databasePath, rawRoot, season, perCategory) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const games = db.prepare("SELECT id FROM games WHERE season_id=? AND game_state='final' ORDER BY id").all(season);
    const candidates = new Map();
    for (const game of games) {
      const gameId = String(game.id);
      const payloadPath = locatePayload(rawRoot, season, gameId);
      if (!payloadPath) continue;
      const payloadText = fs.readFileSync(payloadPath, 'utf8');
      const payloadHash = createHash('sha256').update(payloadText).digest('hex');
      const payload = JSON.parse(payloadText);
      const data = payload.data ?? payload;
      const rawActions = Array.isArray(data.play_by_play) ? data.play_by_play : [];
      const chrono = sortActionsChronologically(rawActions);
      for (let chronoIndex = 0; chronoIndex < chrono.length; chronoIndex++) {
        const action = chrono[chronoIndex];
        const rawIndex = rawActions.indexOf(action);
        const classified = categoryFor(action, chrono, chronoIndex);
        if (!classified) continue;
        const [category, prompt] = classified;
        const rows = candidates.get(category) ?? [];
        const context = chrono.slice(Math.max(0, chronoIndex - 4), Math.min(chrono.length, chronoIndex + 5));
        const markers = context.map((row, offset) => ({
          relativeChronologicalOffset: Math.max(0, chronoIndex - 4) + offset - chronoIndex,
          isCandidateMarker: String(row.action_type ?? '').toLowerCase() === 'possession',
          event: actionSummary(row, rawActions.indexOf(row)),
        }));
        rows.push({
          category,
          reviewPrompt: prompt,
          gameId,
          gameTitle: data.match_title ?? null,
          season,
          sourceFile: path.relative(process.cwd(), payloadPath),
          immutablePayloadSha256: payloadHash,
          targetEvent: actionSummary(action, rawIndex),
          context: markers,
          candidatePossessionMarkersInContext: markers.filter(row => row.isCandidateMarker).map(row => ({
            actionId: row.event.actionId,
            period: row.event.period,
            clock: row.event.clock,
            teamId: row.event.teamId,
            relativeChronologicalOffset: row.relativeChronologicalOffset,
          })),
          reviewer: { possessionStarts: null, disagreementCause: null, referenceEvidence: null, notes: null },
        });
        candidates.set(category, rows);
      }
    }
    return [...candidates.entries()].flatMap(([category, rows]) => {
      const chosen = [];
      const usedGames = new Set();
      for (const row of rows) {
        if (usedGames.has(row.gameId)) continue;
        chosen.push(row);
        usedGames.add(row.gameId);
        if (chosen.length === perCategory) break;
      }
      if (chosen.length < perCategory) {
        for (const row of rows) {
          if (chosen.includes(row)) continue;
          chosen.push(row);
          if (chosen.length === perCategory) break;
        }
      }
      return chosen.map((row, index) => ({ ...row, caseId: `${category}-${String(index + 1).padStart(2, '0')}`, categoryCount: chosen.length }));
    });
  } finally {
    db.close();
  }
}

export function buildNblPossessionReviewSample({ databasePath, rawRoot, season = '2026', perCategory = 4 }) {
  if (!Number.isInteger(perCategory) || perCategory < 1) throw new Error('perCategory must be a positive integer');
  const cases = selectCases(databasePath, rawRoot, String(season), perCategory);
  return {
    schemaVersion: 1,
    generatedAtUtc: new Date().toISOString(),
    purpose: 'Human adjudication worksheet; candidate possession markers/state-runs are hypotheses, not truth.',
    sampling: { method: 'deterministic by canonical game-id and transformer chronological order; select distinct games per category before allowing repeat games', perCategory, caseCount: cases.length },
    reviewerInstructions: [
      'Review against a provider-native event display, video, or official play-by-play that can establish control; the paired box estimate is not truth.',
      'For each case, mark possession start event(s) and controlling team; if evidence is insufficient, leave labels null and record unresolved.',
      'Source action_id and raw payload array order may be out of sequence. Use both rawArrayIndex and chronological context; do not infer chronology from action_id alone.',
      'Keep the worksheet unchanged as generated. Record completed labels in a separate versioned review file with reviewer, evidence links, and review timestamp.',
    ],
    requiredReviewFields: REVIEW_FIELDS,
    cases,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const databasePath = process.argv[2] ?? 'data/SQL/NBL.sqlite';
  const season = process.argv[3] ?? '2026';
  const rawRoot = process.argv[4] ?? 'data/raw/nbl';
  const perCategory = Number(process.argv[5] ?? 4);
  const outputPath = process.argv[6] ?? '/tmp/nbl-possession-review-sample.json';
  const report = buildNblPossessionReviewSample({ databasePath, rawRoot, season, perCategory });
  fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  console.log(JSON.stringify({ outputPath, sampling: report.sampling, categories: Object.fromEntries([...new Set(report.cases.map(row => row.category))].map(category => [category, report.cases.filter(row => row.category === category).length])) }, null, 2));
}
