import assert from 'node:assert/strict';
import test from 'node:test';
import {
	NUMERIC_EVENT_CODES,
	crosswalkProviderEvent,
	crosswalkProviderEvents,
	freeThrowTrips,
	normaliseNumericEvent,
	normaliseProviderDescription,
	providerReboundSubType,
	unmappedProviderEventTypes,
	withDerivedFreeThrowOrdinals,
} from '../src/utils/provider_event_codes.mjs';

test('the numeric codes match the candidate rules', () => {
	assert.deepEqual(NUMERIC_EVENT_CODES, {
		MADE_FIELD_GOAL: 1,
		MISSED_FIELD_GOAL: 2,
		FREE_THROW: 3,
		REBOUND: 4,
		TURNOVER: 5,
		FOUL: 6,
		VIOLATION: 7,
		SUBSTITUTION: 8,
		TIMEOUT: 9,
		JUMP_BALL: 10,
		PERIOD_START: 12,
		PERIOD_END: 13,
	});
});

test('made and missed shots carry the shot result the rules read', () => {
	const made = crosswalkProviderEvent({ event_type: '3FGM', description: '' }, 'bleague');
	const missed = crosswalkProviderEvent({ event_type: '2FGA', description: '' }, 'eurocup');
	assert.equal(made.event.event_type, '1');
	assert.equal(made.event.shot_result, 'made');
	assert.equal(missed.event.event_type, '2');
	assert.equal(missed.event.shot_result, 'missed');
});

test('rebound subtypes come from the league that states them', () => {
	const bleague = crosswalkProviderEvent({ event_type: 'TEAM_OREB', description: '' }, 'bleague');
	assert.equal(bleague.event.sub_type, '1');
	const euroleague = crosswalkProviderEvent({ event_type: 'D', description: 'Def Rebound (1)' }, 'euroleague');
	assert.equal(euroleague.event.sub_type, '0');
	// EuroCup shares the EuroLeague vocabulary.
	const eurocup = crosswalkProviderEvent({ event_type: 'O', description: 'Off Rebound (1)' }, 'eurocup');
	assert.equal(eurocup.event.sub_type, '1');
});

test('the CBA states its rebound kind and free-throw ordinal in the description', () => {
	assert.equal(providerReboundSubType('长白山恩都里队抢到进攻篮板', null), '1');
	assert.equal(providerReboundSubType('长白山恩都里队获得防守篮板', null), '0');
	const cba = crosswalkProviderEvent({
		event_type: 'FTA',
		description: '刘传兴两罚，第一罚命中',
		team_id: 'shanxi-brave',
	}, 'cba');
	assert.equal(cba.event.event_type, '3');
	assert.equal(cba.descriptionNormalised, true);
	assert.match(String(cba.event.description), /\(1 of 2\)/);
});

test('the EuroLeague ordinal is normalised into the form the rules read', () => {
	assert.equal(normaliseProviderDescription('Missed Free Throw (1/2 -  11 pt)', 3), 'Missed Free Throw (1/2 -  11 pt) (1 of 2)');
	const euroleague = crosswalkProviderEvent({
		event_type: 'FTA',
		description: 'Missed Free Throw (2/2 -  4 pt)',
	}, 'euroleague');
	assert.match(String(euroleague.event.description), /\(2 of 2\)/);
});

test('a B.League free-throw trip is consecutive attempts by one team, not broken by a substitution', () => {
	const trips = freeThrowTrips([
		{ event_type: 'FTM', team_id: 'sendai-89ers', period: 1 },
		{ event_type: 'SUB_IN', team_id: 'ibaraki-robots', period: 1 },
		{ event_type: 'FTA', team_id: 'sendai-89ers', period: 1 },
		{ event_type: 'FTM', team_id: 'sendai-89ers', period: 1 },
		{ event_type: '2FGM', team_id: 'sendai-89ers', period: 1 },
		{ event_type: 'FTM', team_id: 'sendai-89ers', period: 1 },
	]);
	assert.deepEqual(trips.map((trip) => trip.rows.length), [3, 1]);
	assert.equal(trips[0].teamId, 'sendai-89ers');
	// A rebound or a period boundary also ends a trip.
	assert.equal(freeThrowTrips([
		{ event_type: 'FTM', team_id: 'A', period: 1 },
		{ event_type: 'DRB', team_id: 'B', period: 1 },
		{ event_type: 'FTM', team_id: 'A', period: 1 },
	]).length, 2);
});

test('the derived ordinal numbers each trip and leaves a single attempt unnumbered', () => {
	const events = [
		{ event_type: 'FTM', team_id: 'A', period: 1, description: 'first' },
		{ event_type: 'FTA', team_id: 'A', period: 1, description: 'second' },
		{ event_type: 'FTM', team_id: 'A', period: 1, description: 'third' },
		{ event_type: '2FGM', team_id: 'A', period: 1, description: 'a made shot ends the trip' },
		{ event_type: 'FTM', team_id: 'A', period: 1, description: 'and-one' },
	];
	const derived = withDerivedFreeThrowOrdinals(events);
	assert.equal(derived[0].description, 'first (1 of 3)');
	assert.equal(derived[1].description, 'second (2 of 3)');
	assert.equal(derived[2].description, 'third (3 of 3)');
	// A single attempt is not numbered: the feed states no cause, so it can be
	// an and-one (already counted) or a technical free throw (no possession end).
	assert.equal(derived[4].description, 'and-one');
	assert.equal(events[0].description, 'first');
	// A provider that states its own ordinal keeps it.
	const stated = withDerivedFreeThrowOrdinals([
		{ event_type: 'FTA', team_id: 'A', period: 1, description: 'free throw (1 of 2)' },
		{ event_type: 'FTM', team_id: 'A', period: 1, description: 'free throw (2 of 2)' },
	]);
	assert.equal(stated[0].description, 'free throw (1 of 2)');
});

test('the B.League crosswalk carries the derived ordinal and other leagues are untouched', () => {
	const events = [
		{ event_type: 'FTA', team_id: 'A', period: 1, description: '#9 エル フリースロー×' },
		{ event_type: 'FTM', team_id: 'A', period: 1, description: '#9 エル フリースロー○' },
	];
	const bleague = crosswalkProviderEvents(events, 'bleague');
	assert.deepEqual(bleague.events.map((event) => event.description), ['#9 エル フリースロー× (1 of 2)', '#9 エル フリースロー○ (2 of 2)']);
	assert.deepEqual(bleague.events.map((event) => event.event_type), ['3', '3']);
	// A league whose feed is not derived keeps its own text.
	const nbl = crosswalkProviderEvents([
		{ event_type: 'FTA', team_id: 'A', period: 1, description: 'Free Throw' },
		{ event_type: 'FTM', team_id: 'A', period: 1, description: 'Free Throw' },
	], 'nbl');
	assert.deepEqual(nbl.events.map((event) => event.description), ['Free Throw', 'Free Throw']);
});

test('a numeric free throw states its result in the description', () => {
	const missed = normaliseNumericEvent({
		event_type: '3.0',
		description: 'MISS Johnson Free Throw 1 of 2',
	});
	assert.equal(missed.event_type, '3');
	assert.equal(missed.shot_result, 'missed');
	const made = normaliseNumericEvent({
		event_type: '3.0',
		description: 'Johnson Free Throw 2 of 2 (4 PTS)',
	});
	assert.equal(made.shot_result, 'made');
	// The ordinal is already the `n of total` form the rule reads.
	assert.match(String(made.description), /(\d+)\s+of\s+(\d+)/);
});

test('a numeric rebound keeps an unstated kind unclassified', () => {
	const plain = normaliseNumericEvent({
		event_type: '4.0',
		description: 'TRAIL BLAZERS Rebound',
	});
	assert.equal(plain.event_type, '4');
	assert.equal(plain.sub_type, null);
	const stated = normaliseNumericEvent({
		event_type: '4.0',
		description: 'Johnson Offensive Rebound',
	});
	assert.equal(stated.sub_type, 'offensive');
	assert.equal(normaliseNumericEvent({ event_type: '4.0', description: 'Johnson Defensive Rebound' }).sub_type, 'defensive');
});

test('a CBA offensive foul ends a possession like a turnover', () => {
	const foul = crosswalkProviderEvent({ event_type: 'FOUL', description: '迪亚洛进攻犯规', team_id: 'shanghai' }, 'cba');
	assert.equal(foul.event.event_type, '5');
	const personal = crosswalkProviderEvent({ event_type: 'FOUL', description: '迪亚洛个人犯规', team_id: 'shanghai' }, 'cba');
	assert.equal(personal.event.event_type, '6');
	// The rule is the CBA's; another catalog keeps its own meaning.
	assert.equal(crosswalkProviderEvent({ event_type: 'FOUL', description: '迪亚洛进攻犯规' }, 'euroleague').event.event_type, '6');
});

test('a rebound the NBL feed states twice at one clock is charged once', () => {
	const repeated = [
		{ event_type: 'ORB', sub_type: 'Offensive', team_id: 'tas', player_id: 'placeholder', period: 3, clock: '07:59' },
		{ event_type: 'ORB', sub_type: 'Offensive', team_id: 'tas', player_id: 'reuben', period: 3, clock: '07:59' },
		{ event_type: 'DRB', sub_type: 'Defensive', team_id: 'mel', player_id: 'milton', period: 3, clock: '07:59' },
	];
	const crosswalked = crosswalkProviderEvents(repeated, 'nbl');
	assert.equal(crosswalked.events.length, 2);
	// The final copy is kept: it carries the resolved player, not the placeholder.
	assert.equal(crosswalked.events[0].player_id, 'reuben');
	// A defensive rebound at the same clock is a different rebound and stays.
	assert.equal(crosswalked.events[1].event_type, '4');
	// The other catalogs keep every row.
	assert.equal(crosswalkProviderEvents(repeated, 'cba').events.length, 3);
});

test('period rows need their clock to say start or end', () => {
	const start = crosswalkProviderEvent({ event_type: 'period', clock: '10:00', description: '' }, 'nbl');
	const end = crosswalkProviderEvent({ event_type: 'period', clock: '00:00', description: '' }, 'nbl');
	const unknown = crosswalkProviderEvent({ event_type: 'PERIOD', clock: '07:31', description: 'period' }, 'bnxt');
	assert.equal(start.event.event_type, '12');
	assert.equal(end.event.event_type, '13');
	assert.ok('ignored' in unknown);
});

test('ignored rows carry the reason instead of a code', () => {
	const steal = crosswalkProviderEvent({ event_type: 'STL', description: '' }, 'korisliiga');
	const block = crosswalkProviderEvent({ event_type: 'FV', description: 'Block (1)' }, 'euroleague');
	const comment = crosswalkProviderEvent({ event_type: 'CM', description: '' }, 'euroleague');
	assert.ok('ignored' in steal && /steal/i.test(steal.ignored));
	assert.ok('ignored' in block && /block/i.test(block.ignored));
	assert.ok('ignored' in comment && /comment/i.test(comment.ignored));
});

test('foul prefix families resolve without an explicit entry', () => {
	const foul = crosswalkProviderEvent({ event_type: 'FOUL_TECHNICAL_CAT1', description: '' }, 'bleague');
	assert.equal(foul.event.event_type, '6');
});

test('a whole game keeps provider order and counts the ignored rows', () => {
	const stream = crosswalkProviderEvents([
		{ event_type: 'PERIOD_START', period: 1, clock: '10:00', description: '' },
		{ event_type: 'STL', period: 1, clock: '09:50', description: '' },
		{ event_type: '2FGM', period: 1, clock: '09:40', description: '' },
	], 'bleague');
	assert.deepEqual(stream.events.map((event) => event.event_type), ['12', '1']);
	assert.equal(stream.ignoredCount, 1);
	assert.equal(stream.ignored[0].eventType, 'STL');
});

test('an unknown string is reported as unmapped rather than guessed', () => {
	const unknown = crosswalkProviderEvent({ event_type: 'SOMETHING_NEW', description: '' }, 'cba');
	assert.ok('ignored' in unknown);
	assert.match(String(unknown.ignored), /No mapped meaning/);
	assert.deepEqual(unmappedProviderEventTypes('cba', ['AST', '2FGM', 'SOMETHING_NEW']), ['SOMETHING_NEW']);
});
