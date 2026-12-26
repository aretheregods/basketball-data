/**
 * @file possession_box_formula.mjs
 * @description Shared box-formula helpers for possession audits.
 *
 * The helpers were previously carried by the retired NBL audit scripts. They
 * stay here so the surviving B.League and cross-league audits keep the same
 * component and formula definitions.
 */

/**
 * @description Counts the box-formula components in a crosswalked stream.
 * @param {Array<Record<string, unknown>>} events - Crosswalked numeric events.
 * @param {string} teamId - The side to count.
 * @returns {{fga: number, fta: number, oreb: number, tov: number}}
 */
export function countComponents(events, teamId) {
	const totals = { fga: 0, fta: 0, oreb: 0, tov: 0 };
	for (const event of events) {
		if (event.team_id == null || String(event.team_id) !== teamId) continue;
		const code = Number(event.event_type);
		const subType = String(event.sub_type || '').toLowerCase();
		if (code === 1 || code === 2) totals.fga += 1;
		else if (code === 3) totals.fta += 1;
		else if (code === 4 && ['1', 'offensive', 'offensive rebound'].includes(subType)) totals.oreb += 1;
		else if (code === 5) totals.tov += 1;
	}
	return totals;
}

/**
 * @description Applies the box formula to component counts.
 * @param {{fga: number, fta: number, oreb: number, tov: number}} totals
 * @returns {number}
 */
export function formulaPossessions(totals) {
	return Number((totals.fga + (0.44 * totals.fta) - totals.oreb + totals.tov).toFixed(2));
}
