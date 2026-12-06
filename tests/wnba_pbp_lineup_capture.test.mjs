import test from 'node:test';
import assert from 'node:assert/strict';
import {
	transformWnbaPbp,
	resolveWnbaPeriodLineups,
	WNBA_UP_TIME_TOLERANCE_SECONDS,
} from '../src/scrapers/wnba/pbp/WnbaPbpTransformer.mjs';

/**
 * @description Builds the box context the transform stage passes for one game.
 * @param {{home: Record<string, number>, away: Record<string, number>}} minutes - Stated minutes per side
 * @param {{home?: string[], away?: string[], homeRoster?: string[], awayRoster?: string[]}} [options] - Starters and roster overrides
 * @returns {Object} Lineup context
 */
function buildContext(minutes, options = {}) {
	const homeRoster = options.homeRoster || Object.keys(minutes.home);
	const awayRoster = options.awayRoster || Object.keys(minutes.away);
	const statsByPlayer = new Map();
	for (const [id, value] of Object.entries(minutes.home)) statsByPlayer.set(id, { upTime: value * 60 });
	for (const [id, value] of Object.entries(minutes.away)) statsByPlayer.set(id, { upTime: value * 60 });
	return {
		homeTeamId: 'HOME',
		awayTeamId: 'AWAY',
		home: options.home || homeRoster.slice(0, 5),
		away: options.away || awayRoster.slice(0, 5),
		rosterByTeam: {
			HOME: homeRoster.map((id) => ({ id, name: id })),
			AWAY: awayRoster.map((id) => ({ id, name: id })),
		},
		statsByPlayer,
	};
}

const fullTime = { A1: 20, A2: 20, A3: 20, A4: 20, A5: 20 };

test('resolveWnbaPeriodLineups recovers the period-start five the deleted break row hid', () => {
	const context = buildContext({
		home: { H1: 15, H2: 20, H3: 20, H4: 20, H5: 20, H6: 5 },
		away: fullTime,
	});
	const events = [
		{ period: 1, event_type: 12, team_id: null, player_id: null, seconds_remaining: 600, description: 'Start of 1st Period' },
		{ period: 2, event_type: 12, team_id: null, player_id: null, seconds_remaining: 600, description: 'Start of 2nd Period' },
		{ period: 1, event_type: 8, team_id: 'HOME', player_id: 'H1', secondary_player_id: 'H6', seconds_remaining: 300, description: 'SUB: H6 FOR H1' },
	];
	const resolved = resolveWnbaPeriodLineups(events, context);

	assert.ok(resolved, 'the unique assignment is resolved');
	assert.deepEqual(resolved.lineupsByPeriod['1'].home, ['H1', 'H2', 'H3', 'H4', 'H5']);
	// The break swap back to H1 is the row the feed deleted; the box minutes
	// state it, because H6 played five minutes and H1 played fifteen.
	assert.deepEqual(resolved.lineupsByPeriod['2'].home, ['H1', 'H2', 'H3', 'H4', 'H5']);
	assert.deepEqual(resolved.lineupsByPeriod['2'].away, ['A1', 'A2', 'A3', 'A4', 'A5']);
});

test('resolveWnbaPeriodLineups withholds a game whose period starts are ambiguous', () => {
	// Two fives are interchangeable across the two periods and the minutes
	// cannot separate them: (H1..H5, H2..H6) and (H2..H6, H1..H5) state the
	// same per-player seconds, and the six-player starter list grounds neither.
	const context = buildContext(
		{ home: { H1: 10, H2: 20, H3: 20, H4: 20, H5: 20, H6: 10 }, away: fullTime },
		{ home: ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'] },
	);
	assert.equal(resolveWnbaPeriodLineups([], context), null);
});

test('resolveWnbaPeriodLineups refuses a five that benches a player the feed names on a foul', () => {
	// The same ambiguous minute split, now with a period-1 foul by H1: a five
	// that puts H1 on the bench during period 1 contradicts the feed's row.
	const context = buildContext(
		{ home: { H1: 10, H2: 20, H3: 20, H4: 20, H5: 20, H6: 10 }, away: fullTime },
		{ home: ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'] },
	);
	const events = [
		{ period: 1, event_type: 12, team_id: null, player_id: null, seconds_remaining: 600, description: 'Start of 1st Period' },
		{ period: 2, event_type: 12, team_id: null, player_id: null, seconds_remaining: 600, description: 'Start of 2nd Period' },
		{ period: 1, event_type: 6, team_id: 'HOME', player_id: 'H1', seconds_remaining: 500, description: 'Personal Foul' },
	];
	const resolved = resolveWnbaPeriodLineups(events, context);

	assert.ok(resolved, 'the foul row leaves one assignment');
	assert.deepEqual(resolved.lineupsByPeriod['1'].home, ['H1', 'H2', 'H3', 'H4', 'H5']);
	assert.deepEqual(resolved.lineupsByPeriod['2'].home, ['H2', 'H3', 'H4', 'H5', 'H6']);
});

test('resolveWnbaPeriodLineups withholds a game whose substitution row names an unresolved player', () => {
	const context = buildContext({
		home: { H1: 15, H2: 20, H3: 20, H4: 20, H5: 20, H6: 5 },
		away: fullTime,
	});
	const events = [
		{ period: 1, event_type: 12, team_id: null, player_id: null, seconds_remaining: 600, description: 'Start of 1st Period' },
		{ period: 2, event_type: 12, team_id: null, player_id: null, seconds_remaining: 600, description: 'Start of 2nd Period' },
		{ period: 1, event_type: 8, team_id: 'HOME', player_id: 'H1', secondary_player_id: null, seconds_remaining: 300, description: 'SUB: Unknown FOR H1' },
	];
	assert.equal(resolveWnbaPeriodLineups(events, context), null);
});

test('transformWnbaPbp captures five-player stints from a feed without break substitutions', () => {
	const lineupContext = buildContext({
		home: { H1: 15, H2: 20, H3: 20, H4: 20, H5: 20, H6: 5 },
		away: fullTime,
	});
	const result = transformWnbaPbp('WNBA-BREAK-ROW', {
		game: { actions: [
			{ actionId: 1, period: 1, clock: 'PT10M00.00S', actionType: 'period', subType: 'start', description: 'Start of 1st Period', scoreHome: '0', scoreAway: '0' },
			{ actionId: 2, period: 1, clock: 'PT05M00.00S', actionType: 'Substitution', teamId: 'HOME', personId: 'H1', description: 'SUB: H6 FOR H1', scoreHome: '0', scoreAway: '0' },
			{ actionId: 3, period: 1, clock: 'PT00M00.00S', actionType: 'period', subType: 'end', description: 'End of 1st Period', scoreHome: '0', scoreAway: '0' },
			// The substitution made at the break is the row the 2025 feed deletes.
			{ actionId: 4, period: 2, clock: 'PT10M00.00S', actionType: 'period', subType: 'start', description: 'Start of 2nd Period', scoreHome: '0', scoreAway: '0' },
			{ actionId: 5, period: 2, clock: 'PT09M00.00S', actionType: '2pt', isFieldGoal: 1, shotResult: 'Made', teamId: 'HOME', personId: 'H1', description: 'H1 Layup', scoreHome: '2', scoreAway: '0' },
			{ actionId: 6, period: 2, clock: 'PT00M00.00S', actionType: 'period', subType: 'end', description: 'End of 2nd Period', scoreHome: '2', scoreAway: '0' },
		] },
	}, 'WNBA2025', lineupContext);

	assert.ok(result.stints.length >= 3, 'the game keeps its stints');
	for (const stint of result.stints) {
		const home = JSON.parse(stint.home_lineup_hash);
		const away = JSON.parse(stint.away_lineup_hash);
		assert.equal(home.length, 5, `home lineup is a five on ${stint.stint_id}`);
		assert.equal(away.length, 5, `away lineup is a five on ${stint.stint_id}`);
	}
	assert.equal(result.stints.at(-1).home_pts, 2);
});

test('transformWnbaPbp keeps a game in the denominator when its fives cannot be determined', () => {
	// The same payload with the recurring minutes removed: nothing separates
	// the two interchangeable fives, so the game keeps stints with an empty
	// lineup instead of vanishing from the exposure count.
	const ambiguous = buildContext(
		{ home: { H1: 10, H2: 20, H3: 20, H4: 20, H5: 20, H6: 10 }, away: fullTime },
		{ home: ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'] },
	);
	const result = transformWnbaPbp('WNBA-AMBIGUOUS', {
		game: { actions: [
			{ actionId: 1, period: 1, clock: 'PT10M00.00S', actionType: 'period', subType: 'start', description: 'Start of 1st Period', scoreHome: '0', scoreAway: '0' },
			{ actionId: 2, period: 1, clock: 'PT00M00.00S', actionType: 'period', subType: 'end', description: 'End of 1st Period', scoreHome: '0', scoreAway: '0' },
			{ actionId: 3, period: 2, clock: 'PT10M00.00S', actionType: 'period', subType: 'start', description: 'Start of 2nd Period', scoreHome: '0', scoreAway: '0' },
			{ actionId: 4, period: 2, clock: 'PT00M00.00S', actionType: 'period', subType: 'end', description: 'End of 2nd Period', scoreHome: '0', scoreAway: '0' },
		] },
	}, 'WNBA2025', ambiguous);

	assert.ok(result.stints.length > 0, 'the game stays in the exposure denominator');
	assert.equal(resolveWnbaPeriodLineups(result.events, ambiguous), null);
});

test('WNBA_UP_TIME_TOLERANCE_SECONDS is the tenth-of-a-minute rounding bound', () => {
	assert.equal(WNBA_UP_TIME_TOLERANCE_SECONDS, 10);
});
