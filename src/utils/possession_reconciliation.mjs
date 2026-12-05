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
 * @param {{onCharge?: (teamId: string, kind: string, detail?: Record<string, unknown>) => void}} [options]
 *   Observation hook only: it cannot change a count.
 * @returns {{home: number, away: number, unresolved: number, reasons: string[], unresolvedEvents: Array<{reason: string, period: number, eventType: number, teamId: string|null, playerId: string|null, description: string}>}}
 */
export function countNbaPossessions(events, teams = {}, options = {}) {
	const sorted = events.map((event, index) => ({ event, index }))
		.sort((a, b) => Number(a.event.period) - Number(b.event.period) || a.index - b.index);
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
	const unresolvedEvents = [];
	let activeEvent = null;
	let activeSourceIndex = null;
	let currentPeriod = null;
	let lastMissedTeam = null;
	let pendingFreeThrows = new Map();
	const playerReboundTotals = new Map();
	let sawPeriodEnd = false;
	let previousScore = null;
	let madeShotContext = null;
	let andOneTeam = null;
	let alreadyCountedTeam = null;

	const charge = (team, kind = 'unknown', detail = undefined) => {
		if (team && team === alreadyCountedTeam) {
			alreadyCountedTeam = null;
			return;
		}
		if (team === homeId) home += 1;
		else if (team === awayId) away += 1;
		else markUnresolved('unknown-offense-team', activeEvent);
		if (team === homeId || team === awayId) options.onCharge?.(String(team), kind, detail);
	};
	const markUnresolved = (reason, event = activeEvent) => {
		unresolved += 1;
		reasons.add(reason);
		if (event) unresolvedEvents.push({
			reason,
			sourceIndex: activeSourceIndex,
			period: Number(event.period),
			eventType: Number(event.event_type),
			teamId: event.team_id == null ? null : String(event.team_id),
			playerId: event.player_id == null ? null : String(event.player_id),
			description: String(event.description || ''),
		});
	};
	const resolvePending = () => {
		if (lastMissedTeam) {
			charge(lastMissedTeam, 'missed-field-goal');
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
		// Some NBA team-event rows (including rebound bookkeeping) have a missing
		// or zero team_id but store the credited team ID in player_id. Accept only
		// exact game-team IDs; player actor IDs cannot otherwise collide here.
		const playerId = event.player_id == null ? null : String(event.player_id);
		if ((rawId === '0' || rawId === null) && (playerId === homeId || playerId === awayId)) return playerId;
		const description = String(event.description || '').trim().toLowerCase();
		for (const [name, id] of aliases) {
			if (name && (description === name || description.startsWith(`${name} `) || description.startsWith(`${name}:`))) return id;
		}
		return rawId;
	};
	const resumedControlAfterTechnical = (sequenceIndex, period) => {
		for (let index = sequenceIndex + 1; index < sorted.length; index += 1) {
			const next = sorted[index].event;
			if (Number(next.period) !== period) return null;
			const nextType = Number(next.event_type);
			if (nextType === 12 || nextType === 13) return null;
			// A foul, a free throw, a substitution or a timeout does not change
			// which team has the ball, so it is passed over: the WNBA feed puts
			// them between the technical free throw and the resumed possession.
			// A foul cannot ground the team instead - reading it off the foul's
			// kind raised the unresolved games, so it is not used.
			// A rebound would name the shooting side's opponent instead of the
			// team that resumed control, so it still ends the search.
			if (nextType === 4 || nextType === 10) return null;
			if ([3, 6, 8, 9].includes(nextType)) continue;
			if ([0, 1, 2, 5].includes(nextType)) {
				const resumedTeam = eventTeam(next);
				return resumedTeam === homeId || resumedTeam === awayId ? resumedTeam : null;
			}
		}
		return null;
	};

	for (let sequenceIndex = 0; sequenceIndex < sorted.length; sequenceIndex += 1) {
		const { event, index: sourceIndex } = sorted[sequenceIndex];
		activeEvent = event;
		activeSourceIndex = sourceIndex;
		const period = Number(event.period);
		const type = Number(event.event_type);
		const team = eventTeam(event);
		const clock = event.clock == null ? null : String(event.clock);
		if (madeShotContext && (period !== madeShotContext.period || clock !== madeShotContext.clock)) {
			madeShotContext = null;
			andOneTeam = null;
			alreadyCountedTeam = null;
		}
		if (currentPeriod !== null && period !== currentPeriod) {
			if (!sawPeriodEnd) {
				markUnresolved('missing-period-end');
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
			if (offense === alreadyCountedTeam) offense = null;
			if (lastMissedTeam === alreadyCountedTeam) lastMissedTeam = null;
			const possessionClosedByPeriodEnd = lastMissedTeam;
			resolvePending();
			if (offense && offense !== possessionClosedByPeriodEnd) charge(offense, 'period-end');
			offense = null;
			madeShotContext = null;
			andOneTeam = null;
			alreadyCountedTeam = null;
			sawPeriodEnd = true;
			continue;
		}
		if (type === 10) {
			// Jump-ball control is not consistently mapped to the winning team.
			if (!team) { markUnresolved('unresolved-jump-ball-control'); }
			else setOffense(team);
			continue;
		}
		const description = String(event.description || '');
		const isMissedFieldGoal = type === 2 || (type === 1 && /^\s*MISS\b/i.test(description));
		if (type === 1 || type === 2) {
			if (!team) { markUnresolved('field-goal-missing-team'); continue; }
			setOffense(team);
			if (!isMissedFieldGoal) {
				charge(team, 'made-field-goal');
				offense = null;
				lastMissedTeam = null;
				pendingFreeThrows.delete(team);
				madeShotContext = clock === null ? null : { team, period, clock };
				andOneTeam = null;
			} else {
				lastMissedTeam = team;
				madeShotContext = null;
				andOneTeam = null;
			}
			continue;
		}
		if (type === 6) {
			if (madeShotContext && team && team !== madeShotContext.team
				&& /(?:S\.FOUL|SHOOTING FOUL)/i.test(description)) {
				andOneTeam = madeShotContext.team;
				alreadyCountedTeam = madeShotContext.team;
			}
			continue;
		}
		if (type === 4) {
			if (!team) { markUnresolved('rebound-missing-team'); continue; }
			// NBA feed emits a team rebound row between attempts in some multi-FT
			// trips. It is a dead-ball bookkeeping event, not live rebound control.
			if (pendingFreeThrows.has(team)) continue;
			const subtype = event.sub_type == null || event.sub_type === '' ? null : Number(event.sub_type);
			const totals = description.match(/Off:(\d+)\s+Def:(\d+)/i);
			let reboundKind = subtype === 1 ? 'offensive' : subtype === 0 ? 'defensive' : null;
			let invalidCounterDelta = false;
			if (!reboundKind && /offensive rebound/i.test(description)) reboundKind = 'offensive';
			if (!reboundKind && /defensive rebound/i.test(description)) reboundKind = 'defensive';
			if (totals && event.player_id != null) {
				const playerId = String(event.player_id);
				const currentTotals = { offensive: Number(totals[1]), defensive: Number(totals[2]) };
				const previousTotals = playerReboundTotals.get(playerId);
				if (!reboundKind && previousTotals) {
					const offensiveDelta = currentTotals.offensive - previousTotals.offensive;
					const defensiveDelta = currentTotals.defensive - previousTotals.defensive;
					if (offensiveDelta === 1 && defensiveDelta === 0) reboundKind = 'offensive';
					if (defensiveDelta === 1 && offensiveDelta === 0) reboundKind = 'defensive';
					if (!reboundKind) invalidCounterDelta = true;
				} else if (!reboundKind) {
					if (currentTotals.offensive === 1 && currentTotals.defensive === 0) reboundKind = 'offensive';
					if (currentTotals.defensive === 1 && currentTotals.offensive === 0) reboundKind = 'defensive';
				}
				// These are cumulative player totals in the action text. A skipped,
				// repeated, or corrected counter is not enough evidence to classify this row.
				playerReboundTotals.set(playerId, currentTotals);
			}
			if (lastMissedTeam) {
				const missedTeam = lastMissedTeam;
				lastMissedTeam = null;
				if (missedTeam !== team) charge(missedTeam, 'missed-field-goal');
				setOffense(team);
			} else if (reboundKind === 'offensive') {
				setOffense(team);
			} else if (reboundKind === 'defensive') {
				if (offense && offense !== team) charge(offense, 'missed-field-goal');
				offense = team;
				pendingFreeThrows.delete(team === homeId ? awayId : homeId);
			} else if (!offense) {
				// The rebound row identifies the team that gains control even when
				// the preceding shot was a team attempt with no player event.
				offense = team;
			} else if (offense && !invalidCounterDelta && !totals) {
				// In this feed the rebound row's team is the controlling team. If it
				// matches the known offense, control was retained; otherwise it ended.
				if (offense !== team) charge(offense, 'missed-field-goal');
				offense = team;
			} else {
				markUnresolved('unknown-rebound-kind');
			}
			continue;
		}
		if (type === 5) {
			if (!team) { markUnresolved('turnover-missing-team'); continue; }
			setOffense(team);
			charge(team, 'turnover');
			offense = team === homeId ? awayId : team === awayId ? homeId : null;
			lastMissedTeam = null;
			continue;
		}
		if (type === 3) {
			if (!team) { markUnresolved('free-throw-missing-team'); continue; }
			const desc = String(event.description || '');
			if (/technical/i.test(desc)) {
				// NBA rules preserve the team that controlled the ball when the
				// technical was assessed; the FT shooter does not determine control.
				if (!offense) {
					if (andOneTeam) continue;
					if (madeShotContext) {
						offense = madeShotContext.team === homeId ? awayId : homeId;
						continue;
					}
					const resumedTeam = resumedControlAfterTechnical(sequenceIndex, period);
					if (resumedTeam) offense = resumedTeam;
					else markUnresolved('technical-free-throw-without-known-possession');
				}
				continue;
			}
			if (/flagrant|clear path|away from play/i.test(desc)) {
				// These penalties award the ball to the offended team after the FT(s).
				offense = team;
				lastMissedTeam = null;
				pendingFreeThrows.delete(team);
				continue;
			}
			setOffense(team);
			const attempt = desc.match(/(\d+)\s+of\s+(\d+)/i);
			const made = String(event.shot_result || '').toLowerCase() === 'made' || scoreDelta > 0;
			if (attempt && Number(attempt[1]) === 1 && Number(attempt[2]) === 1 && andOneTeam === team) {
				if (made) {
					alreadyCountedTeam = null;
					offense = team === homeId ? awayId : team === awayId ? homeId : null;
					lastMissedTeam = null;
				} else {
					offense = team;
					lastMissedTeam = team;
				}
				andOneTeam = null;
				madeShotContext = null;
				continue;
			}
			if (attempt) {
				const [, n, total] = attempt;
				const attemptNumber = Number(n);
				const attemptTotal = Number(total);
				if (attemptNumber < attemptTotal) pendingFreeThrows.set(team, attemptNumber + 1);
				if (Number(n) >= Number(total)) {
					pendingFreeThrows.delete(team);
					if (made) {
						charge(team, 'made-free-throw', { attempts: attemptTotal });
						offense = team === homeId ? awayId : team === awayId ? homeId : null;
						lastMissedTeam = null;
					} else {
						lastMissedTeam = team;
					}
				}
			} else {
				markUnresolved('free-throw-attempt-index-missing');
			}
			continue;
		}
		if (type === 7 && /shot clock|offensive goaltending|double dribble|travel/i.test(String(event.description || ''))) {
			if (team) {
				setOffense(team);
				charge(team, 'violation');
				offense = team === homeId ? awayId : team === awayId ? homeId : null;
			} else { markUnresolved('violation-missing-team'); }
		}
	}
	if (offense || lastMissedTeam) {
		markUnresolved('sequence-not-closed');
	}
	return { home, away, unresolved, reasons: [...reasons].sort(), unresolvedEvents };
}
