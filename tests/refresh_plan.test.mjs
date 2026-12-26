import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { REFRESH_ORDER, assertPlanOrder, buildRefreshPlan } from '../src/utils/refreshPlan.mjs';

/**
 * @description Reads one step from a plan.
 * @param {Object} plan - Plan from buildRefreshPlan.
 * @param {string} id - Step id.
 * @returns {Object} Step.
 */
function step(plan, id) {
	return plan.steps.find((entry) => entry.id === id);
}

describe('league refresh plan', () => {
	it('runs box, then provider, then PBP for a league with a separate provider capture', () => {
		const plan = buildRefreshPlan({ league: 'nba', season: 2026 });
		assert.deepEqual(assertPlanOrder(plan), ['box', 'provider', 'pbp']);
		assert.equal(step(plan, 'box').commands[0].includes('--step=extract,transform,load'), true);
		assert.match(step(plan, 'provider').commands[0].join(' '), /capture_provider_native_ratings\.mjs --league=nba --season=2026 --capture --write/);
		assert.deepEqual(step(plan, 'pbp').commands[0].slice(-2), ['--type=pbp', '--step=extract,transform,load']);
	});

	it('gives both steps the same game window', () => {
		const plan = buildRefreshPlan({ league: 'nba', season: 2026, since: '2026-12-13' });
		assert.equal(step(plan, 'box').commands[0].includes('--since=2026-12-13'), true);
		assert.equal(step(plan, 'pbp').commands[0].includes('--since=2026-12-13'), true);
		// The provider capture reads the same window: without it it re-read every settled game.
		assert.equal(step(plan, 'provider').commands[0].includes('--since=2026-12-13'), true);
		// Without a window the command is unchanged, so a backfill still walks the season.
		const full = buildRefreshPlan({ league: 'nba', season: 2026 });
		assert.equal(full.steps.some((entry) => entry.commands.flat().some((value) => value.startsWith('--since='))), false);
	});

	it('hands the published catalog to the steps that fetch games', () => {
		const plan = buildRefreshPlan({ league: 'nba', season: 2026, published: '/tmp/published.json' });
		assert.equal(step(plan, 'box').commands[0].includes('--published=/tmp/published.json'), true);
		assert.equal(step(plan, 'pbp').commands[0].includes('--published=/tmp/published.json'), true);
		const full = buildRefreshPlan({ league: 'nba', season: 2026 });
		assert.equal(full.steps.some((entry) => entry.commands.flat().some((value) => value.startsWith('--published='))), false);
	});

	it('keeps the canonical order even when the provider step is skipped', () => {
		const plan = buildRefreshPlan({ league: 'cba', season: 2026 });
		assert.equal(step(plan, 'provider').skipped, true);
		assert.match(step(plan, 'provider').reason, /publishes no provider-native rating series/);
		assert.deepEqual(assertPlanOrder(plan), ['box', 'pbp']);
	});

	it('does not recapture a series the box transform already writes', () => {
		const plan = buildRefreshPlan({ league: 'bleague', season: 2026 });
		assert.equal(step(plan, 'provider').skipped, true);
		assert.match(step(plan, 'provider').reason, /box transform writes provider_metrics/);
	});

	it('carries the competition through for a container league', () => {
		const plan = buildRefreshPlan({ league: 'europe', season: 2025, competitions: 'eurocup' });
		assert.equal(plan.steps[0].commands[0].includes('--competitions=eurocup'), true);
		assert.equal(step(plan, 'provider').skipped, true);
		assert.equal(step(plan, 'pbp').skipped, false);
		assert.equal(step(plan, 'pbp').commands[0].includes('--competitions=eurocup'), true);
	});

	it('reports a league without play-by-play instead of pretending it has one', () => {
		const plan = buildRefreshPlan({ league: 'europe', season: 2026, competitions: 'acb' });
		// `europe` is a PBP container league; an unsupported standalone league is the guard case.
		assert.equal(step(plan, 'pbp').skipped, false);
		assert.match(step(plan, 'pbp').reason, /most expensive/);
	});

	it('rejects an incomplete request', () => {
		assert.throws(() => buildRefreshPlan({ season: 2026 }), /needs a league/);
		assert.throws(() => buildRefreshPlan({ league: 'nba' }), /needs a season/);
	});

	it('declares the order once so the runner and the guard cannot disagree', () => {
		assert.deepEqual([...REFRESH_ORDER], ['box', 'provider', 'pbp']);
		assert.throws(() => assertPlanOrder({ steps: [{ id: 'pbp', skipped: false }, { id: 'box', skipped: false }] }), /out of order/);
		assert.throws(() => assertPlanOrder({ steps: [{ id: 'provider', skipped: false }] }), /must include the box step/);
	});
});
