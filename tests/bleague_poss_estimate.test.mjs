import test from 'node:test';
import assert from 'node:assert/strict';

import { boxFormula, formulaWithCoefficient } from '../scripts/audit_bleague_poss_estimate.mjs';

test('the box formula is the one the candidate is scored against', () => {
	// The sample fixture: FGA 74, FTA 5, OREB 18, TOV 7.
	assert.equal(boxFormula({ fga: 74, fta: 5, oreb: 18, tov: 7 }), 65.2);
	// A provider figure is only a match to rounding if this is equal to it.
	assert.notEqual(boxFormula({ fga: 74, fta: 5, oreb: 18, tov: 7 }), 65.1977880512091);
});

test('the coefficient scan varies only the free-throw weight', () => {
	const counts = { fga: 66, fta: 20, oreb: 10, tov: 12 };
	assert.equal(formulaWithCoefficient(counts, 0), 68);
	assert.equal(formulaWithCoefficient(counts, 0.44), 76.8);
	assert.equal(formulaWithCoefficient(counts, 0.475), 77.5);
	// FGA, OREB and TOV keep their weights in every scanned variant.
	assert.equal(Number((formulaWithCoefficient(counts, 0.44) - formulaWithCoefficient(counts, 0)).toFixed(4)), 8.8);
});
