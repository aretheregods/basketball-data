/**
 * Conservative event-sequence possession estimate for canonical NBA PBP rows.
 *
 * A possession is charged to the offense when a made field goal, turnover,
 * defensive rebound, or period end closes its control. Offensive rebounds and
 * non-final free throws retain control. Because technical and unusual retained
 * free throws are not fully represented by the normalized schema, their games
 * are marked unresolved instead of silently guessing.
 *
 * @param {Array<Record<string, unknown>>} events Provider-ordered events for one game.
 * @param {{homeTeamId?: string|null, awayTeamId?: string|null, homeTeamNames?: string[], awayTeamNames?: string[]}} [teams]
 * @returns {{home: number, away: number, unresolved: number, reasons: string[]}}
 */
export function countNbaPossessions(events, teams = {}) {
	const sorted = events.map((event, index) => ({ event, index }))
		.sort((a, b) => Number(a.event.period) - Number(b.event.period) || a.index - b.index)
		.map(({ event }) => event);
	const homeId = teams.homeTeamId == null ? null : String(teams.homeTeamId);
	const awayId = teams.awayTeamId == null ? null : String(teams.awayTeamId);
	const aliases = new Map();
	for (const name of teams.homeTeamNames || []) aliases.set(String(name).trim().toLowerCase(), homeId);
	for (const name of teams.awayTeamNames || []) aliases.set(String(name).trim().toLowerCase(), awayId);
	let offense = null;
	let home = 0;
	let away = 0;
	let unresolved = 0;
	const reasons = new Set();
	let currentPeriod = null;
	let lastMissedTeam = null;
	let pendingFreeThrows = new Map();
	let sawPeriodEnd = false;
	let previousScore = null;

	const charge = (team) => {
		if (team === homeId) home += 1;
		else if (team === awayId) away += 1;
		else { unresolved += 1; reasons.add('unknown-offense-team'); }
	};
	const resolvePending = () => {
		if (lastMissedTeam) {
			charge(lastMissedTeam);
			lastMissedTeam = null;
		}
	};
	const setOffense = (team) => {
		if (!team) return;
		if (!offense) offense = team;
		else if (offense !== team) {
			resolvePending();
			offense = team;
		}
	};
	const eventTeam = (event) => {
		const rawId = event.team_id == null ? null : String(event.team_id);
		if (rawId === homeId || rawId === awayId) return rawId;
		const description = String(event.description || '').trim().toLowerCase();
		for (const [name, id] of aliases) {
			if (name && (description === name || description.startsWith(`${name} `) || description.startsWith(`${name}:`))) return id;
		}
		return rawId;
	};

	for (const event of sorted) {
		const period = Number(event.period);
		const type = Number(event.event_type);
		const team = eventTeam(event);
		if (currentPeriod !== null && period !== currentPeriod) {
			if (!sawPeriodEnd) {
				unresolved += 1;
				reasons.add('missing-period-end');
			}
			resolvePending();
			offense = null;
			pendingFreeThrows.clear();
		}
		currentPeriod = period;
		const score = [Number(event.home_score) || 0, Number(event.away_score) || 0];
		const scoreDelta = previousScore === null ? 0 : (score[0] - previousScore[0]) + (score[1] - previousScore[1]);
		previousScore = score;
		if (type === 12) { sawPeriodEnd = false; continue; }
		if (type === 13) {
			resolvePending();
			if (offense) charge(offense);
			offense = null;
			sawPeriodEnd = true;
			continue;
		}
		if (type === 10) {
			// Jump-ball control is not consistently mapped to the winning team.
			if (!team) { unresolved += 1; reasons.add('unresolved-jump-ball-control'); }
			else setOffense(team);
			continue;
		}
		const description = String(event.description || '');
		const isMissedFieldGoal = type === 2 || (type === 1 && /^\s*MISS\b/i.test(description));
		if (type === 1 || type === 2) {
			if (!team) { unresolved += 1; reasons.add('field-goal-missing-team'); continue; }
			setOffense(team);
			if (!isMissedFieldGoal) {
				charge(team);
				offense = null;
				lastMissedTeam = null;
				pendingFreeThrows.delete(team);
			} else {
				lastMissedTeam = team;
			}
			continue;
		}
		if (type === 4) {
			if (!team) { unresolved += 1; reasons.add('rebound-missing-team'); continue; }
			const subtype = Number(event.sub_type);
			const offensiveCount = description.match(/Off:(\d+)/i);
			const defensiveCount = description.match(/Def:(\d+)/i);
			const isOffensive = subtype === 1 || /offensive rebound/i.test(description) || Number(offensiveCount?.[1]) > 0;
			const isDefensive = subtype === 0 || /defensive rebound|team rebound/i.test(description) || Number(defensiveCount?.[1]) > 0;
			if (lastMissedTeam) {
				const missedTeam = lastMissedTeam;
				lastMissedTeam = null;
				if (missedTeam !== team) charge(missedTeam);
				setOffense(team);
			} else if (isOffensive && !isDefensive) {
				setOffense(team);
			} else if (isDefensive && !isOffensive) {
				if (offense && offense !== team) charge(offense);
				offense = team;
				pendingFreeThrows.delete(team === homeId ? awayId : homeId);
			} else {
				unresolved += 1;
				reasons.add('unknown-rebound-kind');
			}
			continue;
		}
		if (type === 5) {
			if (!team) { unresolved += 1; reasons.add('turnover-missing-team'); continue; }
			setOffense(team);
			charge(team);
			offense = team === homeId ? awayId : team === awayId ? homeId : null;
			lastMissedTeam = null;
			continue;
		}
		if (type === 3) {
			if (!team) { unresolved += 1; reasons.add('free-throw-missing-team'); continue; }
			const desc = String(event.description || '');
			if (/technical|flagrant|clear path|away from play/i.test(desc)) {
				unresolved += 1;
				reasons.add('special-free-throw-sequence');
				continue;
			}
			setOffense(team);
			const attempt = desc.match(/(\d+)\s+of\s+(\d+)/i);
			const made = String(event.shot_result || '').toLowerCase() === 'made' || scoreDelta > 0;
			if (attempt) {
				const [, n, total] = attempt;
				if (Number(n) >= Number(total)) {
					if (made) {
						charge(team);
						offense = team === homeId ? awayId : team === awayId ? homeId : null;
						lastMissedTeam = null;
					} else {
						lastMissedTeam = team;
					}
				}
			} else {
				unresolved += 1;
				reasons.add('free-throw-attempt-index-missing');
			}
			continue;
		}
		if (type === 7 && /shot clock|offensive goaltending|double dribble|travel/i.test(String(event.description || ''))) {
			if (team) {
				setOffense(team);
				charge(team);
				offense = team === homeId ? awayId : team === awayId ? homeId : null;
			} else { unresolved += 1; reasons.add('violation-missing-team'); }
		}
	}
	if (offense || lastMissedTeam) {
		unresolved += 1;
		reasons.add('sequence-not-closed');
	}
	return { home, away, unresolved, reasons: [...reasons].sort() };
}
