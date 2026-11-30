import assert from 'node:assert/strict';
import test from 'node:test';
import { buildNbaCorrectionPlan } from './nba-correction-candidate.mjs';

const game = (id, score = 100) => ({ id, game_state: 'scheduled', home_score: null, away_score: null, score });
const player = (game_id, player_id, patch = {}) => ({
	game_id, team_id: 'home', player_id, player_name: player_id, min: 20, fgm: 4, fga: 8, fg_pct: 0.5,
	fg3m: 1, fg3a: 2, fg3_pct: 0.5, ftm: 1, fta: 2, ft_pct: 0.5, oreb: 1, dreb: 2, reb: 3,
	ast: 2, stl: 1, blk: 0, tov: 1, pf: 1, pts: 10, plus_minus: 0, ts_pct: 0.56, efg_pct: 0.56,
	...patch,
});

test('candidate limits lifecycle/stat changes to source-backed games and excludes quarantined games', () => {
	const current = { games: [game('good'), game('bad')], players: [player('good', 'p'), player('bad', 'q')], teams: [] };
	const rebuilt = {
		games: [
			{ ...game('good'), game_state: 'final', home_score: 100, away_score: 99 },
			{ ...game('bad'), game_state: 'final', home_score: 101, away_score: 99 },
		],
		players: [player('good', 'p', { pts: 11 }), player('bad', 'q', { pts: 11 })],
		teams: [],
	};
	const plan = buildNbaCorrectionPlan({ current, rebuilt, sourceGameIds: ['good', 'bad'], staleStatGameIds: ['good', 'bad'], excludedGameIds: ['bad'] });
	assert.deepEqual(plan.games, [{ key: { id: 'good' }, values: { game_state: 'final', home_score: 100, away_score: 99 } }]);
	assert.deepEqual(plan.players.map((op) => op.key.game_id), ['good']);
});

test('candidate allows exact positive minutes and nulls only verified zero-denominator rates', () => {
	const current = { games: [game('g')], players: [player('g', 'p', { min: 0, fga: 0, fta: 0, ts_pct: 0, efg_pct: 0 })], teams: [] };
	const rebuilt = {
		games: [{ ...game('g'), game_state: 'final', home_score: 100, away_score: 99 }],
		players: [player('g', 'p', { min: 0.016666666666666666, fga: 0, fta: 0, ts_pct: null, efg_pct: null })], teams: [],
	};
	const plan = buildNbaCorrectionPlan({ current, rebuilt, sourceGameIds: ['g'], staleStatGameIds: [], excludedGameIds: [] });
	assert.deepEqual(plan.players[0].values, { min: 0.016666666666666666, ts_pct: null, efg_pct: null });
});

test('candidate does not infer deletions for rows outside source-backed games', () => {
	const current = { games: [], players: [player('no-source', 'p')], teams: [] };
	const plan = buildNbaCorrectionPlan({ current, rebuilt: { games: [], players: [], teams: [] }, sourceGameIds: [], staleStatGameIds: [], excludedGameIds: [] });
	assert.deepEqual(plan.playerDeletes, []);
});

test('candidate preserves missing rate inputs instead of treating missing as a zero denominator', () => {
	const current = { games: [game('g')], players: [player('g', 'p', { fga: null, fta: null, ts_pct: 0, efg_pct: 0 })], teams: [] };
	const rebuilt = {
		games: [{ ...game('g'), game_state: 'final', home_score: 100, away_score: 99 }],
		players: [player('g', 'p', { fga: null, fta: null, ts_pct: null, efg_pct: null })], teams: [],
	};
	const plan = buildNbaCorrectionPlan({ current, rebuilt, sourceGameIds: ['g'], staleStatGameIds: [], excludedGameIds: [] });
	assert.equal(plan.players.length, 0);
});

test('candidate deletes source-backed stale rows and applies full box fields only to reviewed stale-stat games', () => {
	const current = { games: [game('repair')], players: [player('repair', 'kept', { pts: 8 }), player('repair', 'stale')], teams: [] };
	const rebuilt = {
		games: [{ ...game('repair'), game_state: 'final', home_score: 100, away_score: 99 }],
		players: [player('repair', 'kept', { pts: 10 })], teams: [],
	};
	const plan = buildNbaCorrectionPlan({ current, rebuilt, sourceGameIds: ['repair'], staleStatGameIds: ['repair'], excludedGameIds: [] });
	assert.deepEqual(plan.playerDeletes, [{ key: { game_id: 'repair', team_id: 'home', player_id: 'stale' } }]);
	assert.equal(plan.players[0].values.pts, 10);
});

test('reviewed stale-stat repairs cannot overwrite missing or zero minutes', () => {
	const current = { games: [game('repair')], players: [player('repair', 'p', { min: 5 })], teams: [] };
	const rebuilt = {
		games: [{ ...game('repair'), game_state: 'final', home_score: 100, away_score: 99 }],
		players: [player('repair', 'p', { min: 0, pts: 11 })], teams: [],
	};
	const plan = buildNbaCorrectionPlan({ current, rebuilt, sourceGameIds: ['repair'], staleStatGameIds: ['repair'], excludedGameIds: [] });
	assert.equal(plan.players[0].values.pts, 11);
	assert.equal(plan.players[0].values.min, undefined);
});
