import assert from 'node:assert/strict';
import test from 'node:test';
import {
	NUMERIC_EVENT_CODES,
	crosswalkProviderEvent,
	crosswalkProviderEvents,
	normaliseProviderDescription,
	providerReboundSubType,
	unmappedProviderEventTypes,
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
