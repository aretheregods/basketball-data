import test from 'node:test';
import assert from 'node:assert/strict';

import {
	NBL_SHOT_FRAME,
	nblAnchorMap,
	nblDistanceQuartiles,
	nblShotPoint,
} from '../src/scrapers/nbl/pbp/nblShotFrame.mjs';
import { measureSeason } from '../scripts/validate_nbl_shot_frame.mjs';

/** A cell of attempts that all sit near one baseline, as the provider records them. */
const cell = (gameId, teamId, period, xs, three = false) =>
	xs.map(x => ({ gameId, teamId, period, x, y: 50, three }));

test('resolves each team period anchor from that cell, not from another game', () => {
	// The same team, the same period, two different games on opposite halves: a
	// game-less key would collapse these into one anchor and mirror half the data.
	const anchors = nblAnchorMap([
		...cell('g1', 'home', 1, [4, 8, 12]),
		...cell('g1', 'away', 1, [88, 92, 96]),
		...cell('g2', 'home', 1, [86, 90, 94]),
		...cell('g2', 'away', 1, [6, 10, 14]),
	]);
	assert.equal(anchors.get('g1:home:1'), 0);
	assert.equal(anchors.get('g1:away:1'), 100);
	assert.equal(anchors.get('g2:home:1'), 100);
	assert.equal(anchors.get('g2:away:1'), 0);
});

test('an under-powered cell falls back to its team game median rather than guessing', () => {
	const anchors = nblAnchorMap([
		{ gameId: 'g', teamId: 't', period: 1, x: 10 },
		{ gameId: 'g', teamId: 't', period: 2, x: 12 },
		{ gameId: 'g', teamId: 't', period: 3, x: 8 },
	]);
	// Every cell is on the low-x half, so all three resolve to the same baseline.
	assert.deepEqual([...anchors.values()], [0, 0, 0]);
});

test('converts the plane to metres on the 28 m by 15 m court', () => {
	// A shot on the low-x baseline and mid-court width sits on the basket.
	const atRim = nblShotPoint({ x: 0, y: 50, basketX: 0 });
	assert.equal(atRim.distanceMetres, 0);
	assert.equal(atRim.behindBasket, false);
	// 100 x units span 28 m, so x = 100 from the low basket is 28 m away.
	const fullLength = nblShotPoint({ x: 100, y: 50, basketX: 0 });
	assert.equal(fullLength.distanceMetres, 28);
	// 50 y units span 15 m, so the same x with an extreme y adds the width.
	const halfWidth = nblShotPoint({ x: 0, y: 0, basketX: 0 });
	assert.equal(halfWidth.distanceMetres, NBL_SHOT_FRAME.courtMetres.width / 2);
	// Behind the baseline is reported, never clamped.
	assert.equal(nblShotPoint({ x: -4, y: 50, basketX: 0 }).behindBasket, true);
});

test('returns nothing rather than a guessed coordinate', () => {
	assert.equal(nblShotPoint({ x: null, y: 50, basketX: 0 }), null);
	assert.throws(() => nblShotPoint({ x: 5, y: 5, basketX: 50 }), RangeError);
});

test('names zones by a season distance quartile', () => {
	const { cuts, quartileOf } = nblDistanceQuartiles([0, 1, 2, 3, 4, 5, 6, 7]);
	assert.equal(cuts.length, 3);
	assert.equal(quartileOf(0), 1);
	assert.equal(quartileOf(7), 4);
	assert.equal(quartileOf(Number.NaN), 0);
});

test('a season of correctly anchored shots passes every declared condition', () => {
	// Two teams, four periods, both conventions: every two inside the ceiling and
	// every three beyond the arc. The measurement, not the assertion, is what the
	// artifact records; this pins that the conditions are wired to the geometry.
	const attempts = [];
	for (let period = 1; period <= 4; period++) {
		for (let index = 0; index < 6; index++) {
			attempts.push({ gameId: 'g', period, teamId: 'home', x: 2 + index, y: 50, three: false });
			// 25 x units is 7.0 m, just beyond the 6.75 m arc this frame is validated on.
			attempts.push({ gameId: 'g', period, teamId: 'home', x: 25 + index * 0.5, y: 50, three: true });
			attempts.push({ gameId: 'g', period, teamId: 'away', x: 98 - index, y: 50, three: false });
			attempts.push({ gameId: 'g', period, teamId: 'away', x: 75 - index * 0.5, y: 50, three: true });
		}
	}
	const measured = measureSeason({ games: [{ gameId: 'g', attempts: attempts.length }], attempts });
	assert.equal(measured.passes, true);
	assert.equal(measured.geometry.threeBeyondArcShare, 1);
	assert.equal(measured.geometry.twoWithinCeilingShare, 1);
	assert.equal(measured.origin.reading, 'team-anchored plane (sides never flip)');
});

test('a mirrored game fails, so the conditions can reject', () => {
	const attempts = [];
	for (let index = 0; index < 10; index++) {
		// Both teams swap ends after the interval, exactly as a global court records it.
		attempts.push({ gameId: 'g', period: 1, teamId: 'home', x: 2 + index, y: 50, three: false });
		attempts.push({ gameId: 'g', period: 3, teamId: 'home', x: 98 - index, y: 50, three: false });
		attempts.push({ gameId: 'g', period: 1, teamId: 'away', x: 98 - index, y: 50, three: false });
		attempts.push({ gameId: 'g', period: 3, teamId: 'away', x: 2 + index, y: 50, three: false });
	}
	// Every attempt is a two near a baseline, so the frame still explains them —
	// but the origin test must report the halftime flip rather than assuming one.
	const measured = measureSeason({ games: [{ gameId: 'g', attempts: attempts.length }], attempts });
	assert.equal(measured.origin.flipShareAtHalftime, 1);
	assert.equal(measured.origin.reading, 'global court axis (sides flip at halftime)');
});
