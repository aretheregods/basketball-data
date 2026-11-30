import assert from 'node:assert/strict';
import test from 'node:test';
import { reconstructKorisliigaWidgetPossessionCandidate } from '../src/analysis/possessions/korisliiga-widget-candidate.mjs';

const HOME = 'home';
const AWAY = 'away';
const event = (eventType, entityId, extras = {}) => ({
	eventType,
	entityId,
	clock: 'PT8M0S',
	...extras,
});
const run = (events) => reconstructKorisliigaWidgetPossessionCandidate({
	periodData: [{ periodId: 1, events }], homeTeamId: HOME, awayTeamId: AWAY,
});

test('Korisliiga widget event-flow possession candidate', async (t) => {
	await t.test('counts a made field goal and does not double-count its same-clock and-one free throw', () => {
		const result = run([
			event('2pt', HOME, { personId: 'shooter', success: true }),
			event('foul', AWAY, { eventSubType: 'personal' }),
			event('freeThrow', HOME, { personId: 'shooter', eventSubType: '1Of1', success: true }),
		]);
		assert.equal(result.counts[HOME], 1);
		assert.equal(result.diagnostics.andOneFreeThrowsSuppressed, 1);
	});

	await t.test('does not count a second possession when a missed and-one free throw ends in a defensive rebound', () => {
		const result = run([
			event('2pt', HOME, { personId: 'shooter', success: true }),
			event('freeThrow', HOME, { personId: 'shooter', eventSubType: '1Of1', success: false }),
			event('rebound', AWAY, { eventSubType: 'defensive' }),
		]);
		assert.equal(result.counts[HOME], 1);
		assert.equal(result.counts[AWAY], 0);
		assert.equal(result.diagnostics.unmatchedDefensiveRebounds, 0);
	});

	await t.test('keeps a missed and-one possession counted through an offensive rebound and later make', () => {
		const result = run([
			event('2pt', HOME, { personId: 'shooter', success: true }),
			event('freeThrow', HOME, { personId: 'shooter', eventSubType: '1Of1', success: false }),
			event('rebound', HOME, { eventSubType: 'offensive' }),
			event('2pt', HOME, { personId: 'second-shooter', success: true }),
		]);
		assert.equal(result.counts[HOME], 1);
		assert.equal(result.diagnostics.unresolvedSequences.length, 0);
	});

	await t.test('keeps a missed shot alive after an offensive rebound and closes at the later make', () => {
		const result = run([
			event('3pt', HOME, { success: false }),
			event('rebound', HOME, { eventSubType: 'offensive' }),
			event('2pt', HOME, { success: true }),
		]);
		assert.equal(result.counts[HOME], 1);
		assert.equal(result.diagnostics.unresolvedSequences.length, 0);
	});

	await t.test('closes a missed field-goal possession on the opponent defensive rebound', () => {
		const result = run([
			event('2pt', HOME, { success: false }),
			event('rebound', AWAY, { eventSubType: 'defensive' }),
		]);
		assert.equal(result.counts[HOME], 1);
		assert.equal(result.endingCounts.defensiveRebound[HOME], 1);
	});

	await t.test('counts turnover as the offensive team possession ending', () => {
		const result = run([event('turnover', AWAY, { eventSubType: 'badPass' })]);
		assert.equal(result.counts[AWAY], 1);
		assert.equal(result.endingCounts.turnover[AWAY], 1);
	});

	await t.test('counts one possession for a completed made two-shot free-throw trip', () => {
		const result = run([
			event('freeThrow', HOME, { personId: 'shooter', eventSubType: '1Of2', success: true }),
			event('freeThrow', HOME, { personId: 'shooter', eventSubType: '2Of2', success: true }),
		]);
		assert.equal(result.counts[HOME], 1);
		assert.equal(result.endingCounts.finalFreeThrow[HOME], 1);
	});

	await t.test('waits for the rebound after a missed final free throw', () => {
		const result = run([
			event('freeThrow', HOME, { personId: 'shooter', eventSubType: '1Of2', success: true }),
			event('freeThrow', HOME, { personId: 'shooter', eventSubType: '2Of2', success: false }),
			event('rebound', AWAY, { eventSubType: 'defensive' }),
		]);
		assert.equal(result.counts[HOME], 1);
		assert.equal(result.endingCounts.defensiveRebound[HOME], 1);
	});

	await t.test('excludes a technical free throw from possession endings', () => {
		const result = run([
			event('foul', AWAY, { eventSubType: 'coachTechnical' }),
			event('freeThrow', HOME, { personId: 'shooter', eventSubType: '1Of1', success: true }),
		]);
		assert.equal(result.counts[HOME], 0);
		assert.equal(result.diagnostics.exceptionFreeThrowsExcluded, 1);
	});

	await t.test('excludes a flagrant-foul free throw from possession endings', () => {
		const result = run([
			event('foul', AWAY, { eventSubType: 'flagrant' }),
			event('freeThrow', HOME, { personId: 'shooter', eventSubType: '2Of2', success: true }),
		]);
		assert.equal(result.counts[HOME], 0);
		assert.equal(result.diagnostics.exceptionFreeThrowsExcluded, 1);
	});

	await t.test('reports an unlinked one-shot free throw rather than guessing its possession effect', () => {
		const result = run([event('freeThrow', HOME, { eventSubType: '1Of1', success: true })]);
		assert.equal(result.counts[HOME], 0);
		assert.equal(result.diagnostics.unresolvedSequences.length, 1);
	});

	await t.test('resolves a missed unlinked one-shot free throw when the opponent gets the defensive rebound', () => {
		const result = run([
			event('freeThrow', HOME, { eventSubType: '1Of1', success: false }),
			event('rebound', AWAY, { eventSubType: 'defensive' }),
		]);
		assert.equal(result.counts[HOME], 1);
		assert.equal(result.endingCounts.defensiveRebound[HOME], 1);
		assert.equal(result.diagnostics.unmatchedDefensiveRebounds, 0);
		assert.equal(result.diagnostics.unresolvedSequences.length, 0);
	});

	await t.test('closes a pending missed-shot possession at the period boundary', () => {
		const result = run([event('3pt', AWAY, { success: false, clock: 'PT0M0S' })]);
		assert.equal(result.counts[AWAY], 1);
		assert.equal(result.endingCounts.periodEnd[AWAY], 1);
		assert.equal(result.diagnostics.closedAtPeriodEnd, 1);
	});

	await t.test('flags a rebound that conflicts with the team of the unresolved missed shot', () => {
		const result = run([
			event('2pt', HOME, { success: false }),
			event('rebound', AWAY, { eventSubType: 'offensive' }),
		]);
		assert.equal(result.diagnostics.unresolvedSequences.length, 1);
		assert.equal(result.counts[HOME], 0);
		assert.equal(result.counts[AWAY], 0);
	});

	await t.test('flags defensive rebounds without an observed preceding miss', () => {
		const result = run([event('rebound', HOME, { eventSubType: 'defensive' })]);
		assert.equal(result.counts[AWAY], 1);
		assert.equal(result.diagnostics.unmatchedDefensiveRebounds, 1);
	});
});
