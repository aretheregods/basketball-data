import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { auditBnxtIsolatedPbp } from '../scripts/audit_bnxt_isolated_pbp.mjs';

test('BNXT isolated audit separates box-minute exposure from PBP/possession coverage', (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bnxt-pbp-audit-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const ids = Array.from({ length: 10 }, (_, index) => `p${index}`);
	const catalog = {
		games: [
			{ id: 'with-pbp', competition_id: 'bnxt', game_state: 'final', home_team_id: 'h', away_team_id: 'a', home_score: 2, away_score: 0 },
			{ id: 'without-pbp', competition_id: 'bnxt', game_state: 'final', home_team_id: 'h', away_team_id: 'a', home_score: 0, away_score: 0 },
		],
		players: ids.map((player_id, index) => ({ game_id: 'with-pbp', player_id, player_name: player_id, team_id: index < 5 ? 'h' : 'a', min: '40' }))
	};
	const pbp = {
		events: [{ game_id: 'with-pbp', period: 4, player_id: null, home_score: 2, away_score: 0 }],
		stints: [{ game_id: 'with-pbp', home_pts: 2, away_pts: 0, possessions: null, duration_seconds: 2400,
			home_lineup_hash: JSON.stringify(ids.slice(0, 5)), away_lineup_hash: JSON.stringify(ids.slice(5)) }]
	};
	const catalogPath = path.join(dir, 'catalog.json');
	const pbpPath = path.join(dir, 'pbp.json');
	fs.writeFileSync(catalogPath, JSON.stringify(catalog));
	fs.writeFileSync(pbpPath, JSON.stringify(pbp));

	const result = auditBnxtIsolatedPbp(pbpPath, catalogPath);
	assert.equal(result.summary.playerMinuteRows, 10, 'games without PBP must not become zero-exposure comparisons');
	assert.equal(result.summary.playerMinuteMaeSeconds, 0, 'elapsed five-player exposure is counted even without a valid possession estimate');
	assert.equal(result.summary.usable5v5Stints, 0, 'a missing possession estimate still blocks possession-based impact use');
});
