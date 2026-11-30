/**
 * Builds a diagnostic count of possession-ending outcomes from Sportradar Korisliiga events.
 * This is not an accepted possession estimator: provider correction, possession boundaries,
 * and a complete exception taxonomy have not been independently validated.
 *
 * @param {{ periodData: Array<{ periodId: string|number, events: Object[] }>, homeTeamId: string, awayTeamId: string }} input
 * @returns {{ status: string, counts: Record<string, number>, endingCounts: Record<string, Record<string, number>>, diagnostics: Object }}
 */
export function reconstructKorisliigaWidgetPossessionCandidate({ periodData, homeTeamId, awayTeamId }) {
	const teamIds = [String(homeTeamId), String(awayTeamId)];
	const counts = Object.fromEntries(teamIds.map((teamId) => [teamId, 0]));
	const endingCounts = Object.fromEntries(['madeFieldGoal', 'turnover', 'defensiveRebound', 'finalFreeThrow', 'periodEnd']
		.map((kind) => [kind, Object.fromEntries(teamIds.map((teamId) => [teamId, 0]))]));
	const unresolvedSequences = [];
	const unmatchedDefensiveReboundDetails = [];
	const exceptionFreeThrowDetails = [];
	let andOneFreeThrowsSuppressed = 0;
	let exceptionFreeThrowsExcluded = 0;
	let closedAtPeriodEnd = 0;
	let eventsWithUnknownTeam = 0;

	const finish = (teamId, kind) => {
		if (!teamIds.includes(teamId)) {
			eventsWithUnknownTeam++;
			return;
		}
		counts[teamId]++;
		endingCounts[kind][teamId]++;
	};

	for (const period of periodData || []) {
		const events = Array.isArray(period.events) ? period.events : [];
		const exceptionFoulsByClock = new Map();
		for (const event of events.filter((candidate) => candidate.eventType === 'foul' && /technical|flagrant/i.test(String(candidate.eventSubType || '')))) {
			const clock = String(event.clock || '');
			if (!exceptionFoulsByClock.has(clock)) exceptionFoulsByClock.set(clock, []);
			exceptionFoulsByClock.get(clock).push(String(event.eventSubType || 'unknown'));
		}
		const madeFieldGoals = new Set();
		let pendingOffenseTeamId = null;
		let pendingReason = null;
		let countedPossessionTeamId = null;

		for (const event of events) {
			const type = String(event.eventType || '').toLowerCase();
			const eventTeamId = String(event.entityId || '');
			const clock = String(event.clock || '');
			const personId = String(event.personId || '');
			const andOneKey = `${clock}|${eventTeamId}|${personId}`;

			if (type === '2pt' || type === '3pt') {
				if (event.success === true) {
					if (pendingOffenseTeamId && pendingOffenseTeamId !== eventTeamId) {
						unresolvedSequences.push({ periodId: period.periodId, clock, reason: 'made field goal conflicts with unresolved prior offense' });
					}
					pendingOffenseTeamId = null;
					pendingReason = null;
					if (countedPossessionTeamId !== eventTeamId) {
						if (countedPossessionTeamId) {
							unresolvedSequences.push({ periodId: period.periodId, clock, countedPossessionTeamId, eventTeamId, reason: 'made field goal team conflicts with a counted continuation' });
							countedPossessionTeamId = null;
						}
						finish(eventTeamId, 'madeFieldGoal');
					}
					if (personId) madeFieldGoals.add(andOneKey);
				} else if (event.success === false) {
					pendingOffenseTeamId = eventTeamId;
					pendingReason = 'missed field goal awaits rebound, turnover, or free-throw resolution';
				} else {
					unresolvedSequences.push({ periodId: period.periodId, clock, reason: 'field-goal success state is missing' });
				}
				continue;
			}

			if (type === 'turnover') {
				if (pendingOffenseTeamId && pendingOffenseTeamId !== eventTeamId) {
					unresolvedSequences.push({ periodId: period.periodId, clock, reason: 'turnover team conflicts with unresolved prior offense' });
				}
				pendingOffenseTeamId = null;
				pendingReason = null;
				if (countedPossessionTeamId !== eventTeamId) finish(eventTeamId, 'turnover');
				countedPossessionTeamId = null;
				continue;
			}

			if (type === 'rebound') {
				const subtype = String(event.eventSubType || '').toLowerCase();
				if (subtype === 'offensive') {
					if (pendingOffenseTeamId && pendingOffenseTeamId !== eventTeamId) {
						unresolvedSequences.push({ periodId: period.periodId, clock, eventId: event.eventId || null, pendingOffenseTeamId, eventTeamId, reason: 'offensive rebound team conflicts with unresolved shooter' });
					}
					pendingOffenseTeamId = null;
					pendingReason = null;
				} else if (subtype === 'defensive') {
					const offenseTeamId = pendingOffenseTeamId || teamIds.find((teamId) => teamId !== eventTeamId) || '';
					const alreadyCounted = countedPossessionTeamId === offenseTeamId;
					if (!pendingOffenseTeamId && !alreadyCounted) unmatchedDefensiveReboundDetails.push({ periodId: period.periodId, clock, eventId: event.eventId || null, reboundTeamId: eventTeamId, inferredPossessionTeamId: offenseTeamId });
					if (!alreadyCounted) finish(offenseTeamId, 'defensiveRebound');
					pendingOffenseTeamId = null;
					pendingReason = null;
					countedPossessionTeamId = null;
				} else {
					unresolvedSequences.push({ periodId: period.periodId, clock, reason: 'rebound subtype is unknown' });
				}
				continue;
			}

			if (type === 'freethrow') {
				const attempt = String(event.eventSubType || '').match(/^(\d+)Of(\d+)$/i);
				if (!attempt) {
					unresolvedSequences.push({ periodId: period.periodId, clock, reason: 'free-throw sequence marker is not parseable' });
					continue;
				}
				if (Number(attempt[1]) !== Number(attempt[2])) continue;
				if (exceptionFoulsByClock.has(clock)) {
					exceptionFreeThrowsExcluded++;
					exceptionFreeThrowDetails.push({ periodId: period.periodId, clock, eventId: event.eventId || null, eventSubType: event.eventSubType, foulSubtypesAtClock: exceptionFoulsByClock.get(clock) });
					continue;
				}
				if (madeFieldGoals.delete(andOneKey)) {
					andOneFreeThrowsSuppressed++;
					if (event.success === false) {
						pendingOffenseTeamId = eventTeamId;
						pendingReason = 'missed and-one free throw awaits rebound';
						countedPossessionTeamId = eventTeamId;
					} else if (event.success === true) {
					pendingOffenseTeamId = null;
					pendingReason = null;
					if (countedPossessionTeamId === eventTeamId) countedPossessionTeamId = null;
				}
					continue;
				}
				if (Number(attempt[2]) === 1) {
					if (event.success === false) {
						pendingOffenseTeamId = eventTeamId;
						pendingReason = 'missed unlinked one-shot free throw awaits rebound';
					} else {
						unresolvedSequences.push({ periodId: period.periodId, clock, eventId: event.eventId || null, teamId: eventTeamId, reason: 'unlinked one-shot free throw may be and-one or another exception' });
					}
					continue;
				}
				if (event.success === true) {
					pendingOffenseTeamId = null;
					pendingReason = null;
					if (countedPossessionTeamId !== eventTeamId) finish(eventTeamId, 'finalFreeThrow');
					countedPossessionTeamId = null;
				} else if (event.success === false) {
					pendingOffenseTeamId = eventTeamId;
					pendingReason = 'missed final free throw awaits rebound';
				} else {
					unresolvedSequences.push({ periodId: period.periodId, clock, reason: 'final free-throw success state is missing' });
				}
			}
		}

		if (pendingOffenseTeamId) {
			if (countedPossessionTeamId !== pendingOffenseTeamId) finish(pendingOffenseTeamId, 'periodEnd');
			closedAtPeriodEnd++;
			if (!pendingReason) unresolvedSequences.push({ periodId: period.periodId, clock: '', teamId: pendingOffenseTeamId, reason: 'possession closed at period boundary without a recognized ending event' });
		}
	}

	return {
		status: 'diagnostic_unvalidated',
		counts,
		endingCounts,
		diagnostics: {
			andOneFreeThrowsSuppressed,
			exceptionFreeThrowsExcluded,
			exceptionFreeThrowDetails,
			unmatchedDefensiveRebounds: unmatchedDefensiveReboundDetails.length,
			unmatchedDefensiveReboundDetails,
			closedAtPeriodEnd,
			eventsWithUnknownTeam,
			unresolvedSequences,
		},
	};
}
