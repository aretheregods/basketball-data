import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildNblPossessionReviewSample } from '../scripts/build_nbl_possession_review_sample.mjs';

function fixtureGame(gameId) {
  const home = { id: `home-${gameId}`, name: 'Home' };
  const away = { id: `away-${gameId}`, name: 'Away' };
  return {
    data: {
      match_title: `Home vs Away ${gameId}`,
      home_team: home,
      away_team: away,
      play_by_play: [
        { action_id: 1, period: 1, clock: '10:00', action_type: 'period', sub_type: 'Start', team: null },
        { action_id: 2, period: 1, clock: '10:00', action_type: 'jumpBall', sub_type: 'Won', team: home },
        { action_id: 3, period: 1, clock: '09:45', action_type: '2pt', sub_type: 'Layup', success: true, team: home },
        { action_id: 4, period: 1, clock: '09:44', action_type: 'possession', team: away },
      ],
    },
  };
}

test('builds a deterministic distinct-game review sample with payload hashes and event context', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nbl-possession-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databasePath = path.join(root, 'nbl.sqlite');
  const rawRoot = path.join(root, 'raw');
  const db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE games (id TEXT PRIMARY KEY, season_id TEXT NOT NULL, game_state TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO games (id, season_id, game_state) VALUES (?, ?, ?)');
  for (const id of ['game-a', 'game-b']) {
    insert.run(id, '2026', 'final');
    const directory = path.join(rawRoot, 'pbp', '2026');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `${id}.json`), JSON.stringify(fixtureGame(id)));
  }
  db.close();

  const sample = buildNblPossessionReviewSample({ databasePath, rawRoot, season: '2026', perCategory: 2 });
  const jumps = sample.cases.filter(row => row.category === 'jump_ball');
  assert.equal(jumps.length, 2);
  assert.equal(new Set(jumps.map(row => row.gameId)).size, 2);
  assert.ok(sample.cases.every(row => /^[a-f0-9]{64}$/.test(row.immutablePayloadSha256)));
  assert.ok(sample.cases.every(row => row.context.length > 0));
  assert.ok(sample.cases.every(row => row.reviewer.possessionStarts === null));
});

test('rejects invalid per-category sample sizes', () => {
  assert.throws(() => buildNblPossessionReviewSample({ databasePath: 'unused', rawRoot: 'unused', perCategory: 0 }), /positive integer/);
});
