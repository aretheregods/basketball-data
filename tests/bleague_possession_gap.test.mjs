import test from 'node:test';
import assert from 'node:assert/strict';

import {
	freeThrowRowsWithOrdinal,
	freeThrowTrips,
	withFreeThrowOrdinals,
} from '../scripts/diagnose_bleague_possession_gap.mjs';

const events = [
	{ event_type: 'FTM', team_id: 'sendai-89ers', period: 1, description: 'first' },
	{ event_type: 'SUB_IN', team_id: 'ibaraki-robots', period: 1, description: 'a substitution does not end a trip' },
	{ event_type: 'FTA', team_id: 'sendai-89ers', period: 1, description: 'second' },
	{ event_type: 'FTM', team_id: 'sendai-89ers', period: 1, description: 'third' },
	{ event_type: '2FGM', team_id: 'sendai-89ers', period: 1, description: 'a made shot ends the trip' },
	{ event_type: 'FTM', team_id: 'sendai-89ers', period: 1, description: 'and-one' },
	{ event_type: 'PERIOD_END', team_id: null, period: 1, description: 'the period ends the trip' },
	{ event_type: 'FTA', team_id: 'sendai-89ers', period: 2, description: 'next period' },
];

test('a free-throw trip is consecutive attempts by one team, not broken by a substitution', () => {
	const trips = freeThrowTrips(events);
	assert.equal(trips.length, 3);
	assert.deepEqual(trips.map((trip) => trip.rows.length), [3, 1, 1]);
	assert.deepEqual(trips.map((trip) => trip.teamId), ['sendai-89ers', 'sendai-89ers', 'sendai-89ers']);
	// A rebound or a turnover also ends a trip: it is the possession, not the clock.
	const broken = freeThrowTrips([
		{ event_type: 'FTM', team_id: 'A', period: 1 },
		{ event_type: 'DRB', team_id: 'B', period: 1 },
		{ event_type: 'FTM', team_id: 'A', period: 1 },
	]);
	assert.equal(broken.length, 2);
});

test('the counterfactual numbers each trip and never guesses across a shot', () => {
	const annotated = withFreeThrowOrdinals(events);
	assert.equal(annotated[0].description, 'first (1 of 3)');
	assert.equal(annotated[2].description, 'second (2 of 3)');
	assert.equal(annotated[3].description, 'third (3 of 3)');
	assert.equal(annotated[5].description, 'and-one (1 of 1)');
	assert.equal(annotated[7].description, 'next period (1 of 1)');
	// The original rows are not mutated.
	assert.equal(events[0].description, 'first');
});

test('B.League free-throw rows state no ordinal, so the production rule reads none', () => {
	assert.equal(freeThrowRowsWithOrdinal(events), 0);
	assert.equal(freeThrowRowsWithOrdinal([{ event_type: 'FTA', description: 'free throw (2 of 2)' }]), 1);
	assert.equal(freeThrowRowsWithOrdinal([{ event_type: '2FGA', description: 'shot (1 of 2)' }]), 0);
});
