import test from 'node:test';
import assert from 'node:assert/strict';

import { NBL_TIGHTENED_RULE, tightenedChargeWeight } from '../scripts/audit_nbl_tightened_rule.mjs';
import { NBL_FIXTURE_BOX_ACCEPTANCE } from '../scripts/audit_nbl_fixture_box_candidate.mjs';

test('the tightened rule credits 0.44 per free-throw attempt, not a whole possession', () => {
	assert.equal(NBL_TIGHTENED_RULE.freeThrowWeightPerAttempt, 0.44);
	assert.equal(tightenedChargeWeight('made-free-throw', { attempts: 2 }), 0.88);
	assert.equal(tightenedChargeWeight('made-free-throw', { attempts: 3 }), 1.32);
	assert.equal(tightenedChargeWeight('made-free-throw', { attempts: 1 }), 0.44);
	assert.equal(tightenedChargeWeight('made-free-throw'), 0.44);
});

test('the tightened rule drops the period-end charge and leaves every other ending at one', () => {
	assert.equal(NBL_TIGHTENED_RULE.periodEndWeight, 0);
	assert.equal(tightenedChargeWeight('period-end'), 0);
	for (const kind of ['made-field-goal', 'missed-field-goal', 'turnover', 'violation']) {
		assert.equal(tightenedChargeWeight(kind), 1);
	}
});

test('the tightened variant reuses the shipped ±2.0 and 90% bar instead of lowering it', () => {
	assert.deepEqual(NBL_TIGHTENED_RULE, { freeThrowWeightPerAttempt: 0.44, periodEndWeight: 0 });
	assert.equal(NBL_FIXTURE_BOX_ACCEPTANCE.maxMeanAbsoluteDifference, 2.0);
	assert.equal(NBL_FIXTURE_BOX_ACCEPTANCE.minWithinOneShare, 0.9);
});
