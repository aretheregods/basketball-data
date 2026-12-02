import test from 'node:test';
import assert from 'node:assert/strict';
import {
	resolveTeamGameMinutes,
	formatTeamMinutes,
	OT_DERIVATION_MINUTE_TOLERANCE,
} from '../src/utils/teamMinutes.mjs';

test.describe('team game-length resolution', () => {
	test('a roster that matches the declared length leaves it declared', () => {
		const resolved = resolveTeamGameMinutes(200, 200);
		assert.equal(resolved.minutes, 200);
		assert.equal(resolved.derived, false);
		assert.equal(formatTeamMinutes(resolved.minutes), '200:00');
	});

	test('a roster excess above one extra period becomes the derived length', () => {
		// B.League `PlayTime` vocabulary: provider publishes the overtime total itself,
		// but the same roster arithmetic has to reproduce the six pinned leagues.
		const resolved = resolveTeamGameMinutes(200, 225);
		assert.equal(resolved.minutes, 225);
		assert.equal(resolved.derived, true);
		assert.equal(formatTeamMinutes(resolved.minutes), '225:00');
	});

	test('a roster excess inside the one-to-five minute band is not overtime', () => {
		const resolved = resolveTeamGameMinutes(200, 200 + OT_DERIVATION_MINUTE_TOLERANCE);
		assert.equal(resolved.minutes, 200);
		assert.equal(resolved.derived, false);

		const above = resolveTeamGameMinutes(200, 200 + OT_DERIVATION_MINUTE_TOLERANCE + 0.5);
		assert.equal(above.derived, true);
	});

	test('a derived length is rounded to the nearest second', () => {
		// Player minute vocabulary: `"37:25"` parses to a repeating decimal, and the
		// published team length must not inherit it.
		const resolved = resolveTeamGameMinutes(200, 225.999_999);
		assert.equal(resolved.minutes, 226);
		assert.equal(formatTeamMinutes(resolved.minutes), '226:00');
		// A `"45:25"` player row is `45.41666...` minutes, so a five-player roster
		// sums to repeating seconds that must be rounded before publication.
		const repeating = resolveTeamGameMinutes(200, 5 * (45 + 25 / 60));
		assert.equal(repeating.derived, true);
		assert.equal(formatTeamMinutes(repeating.minutes), '227:05');
	});

	test('a missing declaration uses the roster and never invents a length', () => {
		assert.deepEqual(resolveTeamGameMinutes(null, 225), {
			minutes: 225, declared: null, playerSum: 225, derived: true,
		});
		assert.equal(resolveTeamGameMinutes(null, null).minutes, null);
	});

	test('a missing roster keeps the declared length instead of shrinking it', () => {
		const resolved = resolveTeamGameMinutes(240, null);
		assert.equal(resolved.minutes, 240);
		assert.equal(resolved.derived, false);
		assert.equal(formatTeamMinutes(null), null);
	});

	test('a zero declaration resolves to the rounded roster sum', () => {
		// The official NBA payload can publish `"0:00"` for a team while its players
		// sum to a repeating decimal.
		const resolved = resolveTeamGameMinutes(0, 239.999_999_999_999_97);
		assert.equal(resolved.declared, null);
		assert.equal(resolved.derived, true);
		assert.equal(resolved.minutes, 240);
	});

	test('a declared total below the roster is raised to the roster sum', () => {
		// `0022600260` stores `60` for a team whose players sum to 240.
		const resolved = resolveTeamGameMinutes(60, 240);
		assert.equal(resolved.minutes, 240);
		assert.equal(resolved.derived, true);
	});
});
