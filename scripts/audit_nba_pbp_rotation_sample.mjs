#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseClockToSeconds, transformNbaPbp } from '../src/scrapers/nba/pbp/NbaPbpTransformer.mjs';

function getActions(payload) {
	return payload?.game?.actions || payload?.game?.plays || payload?.actions || payload?.plays ||
		payload?.resultSets?.find((set) => set?.name === 'PlayByPlay')?.rowSet || [];
}

function getRotationRows(payload) {
	const rows = [];
	for (const set of payload?.resultSets || []) {
		if (!Array.isArray(set?.headers) || !Array.isArray(set?.rowSet)) continue;
		const index = Object.fromEntries(set.headers.map((header, i) => [header, i]));
		for (const row of set.rowSet) rows.push({ id: String(row[index.PERSON_ID]), teamId: String(row[index.TEAM_ID]),
			in: Number(row[index.IN_TIME_REAL]), out: Number(row[index.OUT_TIME_REAL]) });
	}
	return rows;
}

function validFive(lineup, roster, teamId) {
	return lineup.length === 5 && new Set(lineup).size === 5 &&
		lineup.every((id) => roster.some((player) => player.id === id && player.teamId === teamId));
}

function elapsedGameSeconds(period, clock) {
	const periodNumber = Number(period);
	const periodLength = periodNumber <= 4 ? 720 : 300;
	const elapsedBeforePeriod = periodNumber <= 4 ? (periodNumber - 1) * 720 : 4 * 720 + (periodNumber - 5) * 300;
	return elapsedBeforePeriod + periodLength - parseClockToSeconds(String(clock || ''), periodNumber);
}

function compareStintsWithRotation(stints, rotations, roster, homeTeamId, awayTeamId) {
	const examples = [];
	let positiveStints = 0, lineupSidesCompared = 0, lineupSidesMatched = 0;
	let midpointWithoutFive = 0, interiorRotationBoundaries = 0;
	let stintsWithRotationMismatch = 0, secondsInRotationMismatchStints = 0;
	for (const stint of stints) {
		if (!(Number(stint.duration_seconds) > 0)) continue;
		positiveStints++;
		const period = Number(stint.period);
		const start = elapsedGameSeconds(period, stint.start_clock);
		const end = elapsedGameSeconds(period, stint.end_clock);
		if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
		const midpoint = (start + end) / 2;
		let stintMatchesRotation = true;
		for (const [side, teamId, lineupField] of [
			['home', homeTeamId, 'home_lineup_hash'], ['away', awayTeamId, 'away_lineup_hash'],
		]) {
			let candidate = [];
			try { candidate = JSON.parse(stint[lineupField] || '[]').map(String).sort(); } catch { /* recorded below as mismatch */ }
			const official = rotations.filter((row) => row.teamId === teamId && row.in <= midpoint * 10 && row.out > midpoint * 10)
				.map((row) => row.id).sort();
			lineupSidesCompared++;
			if (official.length !== 5 || !validFive(official, roster, teamId)) midpointWithoutFive++;
			const matches = official.length === 5 && candidate.length === 5
				&& candidate.length === new Set(candidate).size
				&& candidate.every((id, index) => id === official[index]);
			if (matches) lineupSidesMatched++;
			else {
				stintMatchesRotation = false;
				if (examples.length < 30) examples.push({ gameId: String(stint.game_id), period, side,
					startClock: stint.start_clock, endClock: stint.end_clock, durationSeconds: Number(stint.duration_seconds),
					candidatePlayerIds: candidate, officialPlayerIds: official });
			}
			const boundaries = rotations.filter((row) => row.teamId === teamId)
				.flatMap((row) => [row.in / 10, row.out / 10])
				.filter((time) => time > start + 1 && time < end - 1);
			if (boundaries.length) interiorRotationBoundaries++;
		}
		if (!stintMatchesRotation) {
			stintsWithRotationMismatch++;
			secondsInRotationMismatchStints += Number(stint.duration_seconds);
		}
	}
	return { positiveStints, lineupSidesCompared, lineupSidesMatched, midpointWithoutFive,
		lineupSidesMismatched: lineupSidesCompared - lineupSidesMatched,
		lineupSideCoveragePct: lineupSidesCompared ? Number((100 * lineupSidesMatched / lineupSidesCompared).toFixed(3)) : null,
		stintsWithRotationMismatch, secondsInRotationMismatchStints,
		lineupSidesWithInteriorRotationBoundary: interiorRotationBoundaries, examples };
}

function comparePeriodStarts(events, starters, rotations, homeTeamId, awayTeamId) {
	const lineups = { home: new Set(starters.home), away: new Set(starters.away) };
	const periods = [...new Set(events.map((event) => Number(event.period)))].sort((a, b) => a - b);
	const comparisons = [];
	let elapsedBeforePeriod = 0;
	for (const period of periods) {
		const periodEvents = events.filter((row) => Number(row.period) === period);
		const periodLength = period <= 4 ? 720 : 300;
		const boundarySubstitutions = periodEvents.filter((event) => Number(event.event_type) === 8
			&& event.player_id && Number(event.seconds_remaining) >= periodLength);
		const applySubstitution = (event) => {
			const teamId = String(event.team_id ?? ''), side = teamId === homeTeamId ? 'home' : teamId === awayTeamId ? 'away' : null;
			if (!side) return;
			const playerId = String(event.player_id), incomingId = String(event.secondary_player_id || '');
			const role = String(event.sub_type || '').toLowerCase();
			if (role === 'in') lineups[side].add(playerId);
			else if (role === 'out') { lineups.home.delete(playerId); lineups.away.delete(playerId); }
			else if (lineups[side].delete(playerId) && incomingId) lineups[side].add(incomingId);
		};
		for (const event of boundarySubstitutions) applySubstitution(event);
		if (period > 1) {
			const point = elapsedBeforePeriod * 10 + 5;
			for (const [side, teamId] of [['home', homeTeamId], ['away', awayTeamId]]) {
				const carried = [...lineups[side]].sort();
				const official = rotations.filter((row) => row.teamId === teamId && row.in <= point && row.out > point).map((row) => row.id).sort();
				comparisons.push({ period, side, carriedPlayerIds: carried, officialPlayerIds: official,
					carriedCount: carried.length, officialCount: official.length,
					matches: carried.length === 5 && official.length === 5 && carried.every((id, i) => id === official[i]) });
			}
		}
		for (const event of periodEvents) {
			if (Number(event.event_type) === 8 && event.player_id && !boundarySubstitutions.includes(event)) applySubstitution(event);
		}
		elapsedBeforePeriod += period <= 4 ? 720 : 300;
	}
	return comparisons;
}

function auditReconstructedActorMembership(events, initialLineups, homeTeamId, awayTeamId) {
	let homeLineup = new Set(initialLineups.home || []), awayLineup = new Set(initialLineups.away || []);
	let checked = 0, mismatches = 0;
	for (const period of [...new Set(events.map((event) => Number(event.period)))].sort((a, b) => a - b)) {
		const seeded = initialLineups.lineupsByPeriod?.[String(period)];
		if (seeded) { homeLineup = new Set(seeded.home); awayLineup = new Set(seeded.away); }
		for (const event of events.filter((row) => Number(row.period) === period)) {
			const eventType = Number(event.event_type), playerId = String(event.player_id ?? ''), teamId = String(event.team_id ?? '');
			if ([1, 2, 3, 4, 5].includes(eventType) && playerId && playerId !== '0') {
				if (teamId === homeTeamId) { checked++; if (!homeLineup.has(playerId)) mismatches++; }
				else if (teamId === awayTeamId) { checked++; if (!awayLineup.has(playerId)) mismatches++; }
			}
			if (eventType !== 8 || !playerId) continue;
			const role = String(event.sub_type || '').toLowerCase();
			if (role === 'in' && teamId === homeTeamId) homeLineup.add(playerId);
			else if (role === 'in' && teamId === awayTeamId) awayLineup.add(playerId);
			else if (role === 'out') { homeLineup.delete(playerId); awayLineup.delete(playerId); }
			else if (teamId === homeTeamId) {
				if (homeLineup.delete(playerId) && event.secondary_player_id) homeLineup.add(String(event.secondary_player_id));
			} else if (teamId === awayTeamId) {
				if (awayLineup.delete(playerId) && event.secondary_player_id) awayLineup.add(String(event.secondary_player_id));
			} else if (homeLineup.has(playerId)) {
				homeLineup.delete(playerId);
				if (event.secondary_player_id) homeLineup.add(String(event.secondary_player_id));
			} else if (awayLineup.has(playerId)) {
				awayLineup.delete(playerId);
				if (event.secondary_player_id) awayLineup.add(String(event.secondary_player_id));
			}
		}
	}
	return { checked, mismatches };
}

/** Rebuild a GameRotation sample in memory, preferring audited NBA CDN overrides, without writes. */
export async function auditNbaPbpRotationSample({ sampleManifest, sourceAuditDir, databasePath }) {
	const sample = JSON.parse(await fs.readFile(sampleManifest, 'utf8'));
	const sourceAuditDirectories = Array.isArray(sourceAuditDir)
		? sourceAuditDir.map((directory) => path.resolve(directory))
		: String(sourceAuditDir).split(',').map((directory) => path.resolve(directory.trim())).filter(Boolean);
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const games = [];
		const rotationPlayerMinuteErrors = [];
		const rotationTeamMinuteErrors = [];
		for (const gameId of sample.gameIds) {
			let override = null;
			for (const directory of sourceAuditDirectories) {
				for (const filename of [`nba-cdn-${gameId}.json`, `nba-cdn-${gameId}-status-200.json`]) {
					const candidate = path.join(directory, filename);
					if (await fs.access(candidate).then(() => true).catch(() => false)) { override = candidate; break; }
				}
				if (override) break;
			}
			const canonicalCapture = path.resolve(`data/raw/nba/pbp/${2000 + Number(String(gameId).slice(3, 5))}/${gameId}.json`);
			const sourcePath = override || canonicalCapture;
			const raw = JSON.parse(await fs.readFile(sourcePath, 'utf8'));
			const game = db.prepare('SELECT id,home_team_id,away_team_id,home_score,away_score FROM games WHERE id=?').get(String(gameId));
			if (!game) throw new Error(`No canonical NBA game row for ${gameId}`);
			const rows = db.prepare('SELECT player_id,player_name,team_id,start_position,min FROM player_game_stats WHERE game_id=?').all(String(gameId));
			const roster = rows.map((p) => ({ id: String(p.player_id), name: String(p.player_name || ''), teamId: String(p.team_id), boxMinutes: Number(p.min) }));
			const homeTeamId = String(game.home_team_id), awayTeamId = String(game.away_team_id);
			const homeRoster = roster.filter((p) => p.teamId === homeTeamId), awayRoster = roster.filter((p) => p.teamId === awayTeamId);
			const starters = { home: [], away: [] };
			for (const player of rows) {
				if (!String(player.start_position || '').trim()) continue;
				if (String(player.team_id) === homeTeamId) starters.home.push(String(player.player_id));
				if (String(player.team_id) === awayTeamId) starters.away.push(String(player.player_id));
			}
			const lineupContext = {
				...starters, homeTeamId, awayTeamId,
				rosterByTeam: { [homeTeamId]: homeRoster, [awayTeamId]: awayRoster },
			};
			const initialTransform = transformNbaPbp(String(gameId), raw, 'NBA2026', lineupContext);
			const initialEvents = initialTransform.events || [];
			const rotationDir = path.resolve(`data/raw/nba/gamerotation/2026-27/${gameId}`);
			const rotationFile = (await fs.readdir(rotationDir)).filter((name) => name.endsWith('.json')).sort().at(-1);
			if (!rotationFile) throw new Error(`No GameRotation capture for ${gameId}`);
			const rotations = getRotationRows(JSON.parse(await fs.readFile(path.join(rotationDir, rotationFile), 'utf8')));
			const lineupsByPeriod = {};
			let elapsedBeforePeriod = 0;
			for (const period of [...new Set(initialEvents.map((event) => Number(event.period)))].sort((a, b) => a - b)) {
				const point = elapsedBeforePeriod * 10 + 5;
				const home = rotations.filter((row) => row.teamId === homeTeamId && row.in <= point && row.out > point).map((row) => row.id);
				const away = rotations.filter((row) => row.teamId === awayTeamId && row.in <= point && row.out > point).map((row) => row.id);
				if (validFive(home, roster, homeTeamId) && validFive(away, roster, awayTeamId)) lineupsByPeriod[String(period)] = { home, away };
				elapsedBeforePeriod += period <= 4 ? 720 : 300;
			}
			const transformed = transformNbaPbp(String(gameId), raw, 'NBA2026', { ...lineupContext, lineupsByPeriod });
			const events = transformed.events || [], stints = transformed.stints || [], terminal = events.at(-1);
			const carryForwardStints = initialTransform.stints || [];
			const carryForwardActorAudit = auditReconstructedActorMembership(initialEvents, starters, homeTeamId, awayTeamId);
			const carryForwardExactFiveSeconds = carryForwardStints.reduce((sum, stint) => {
				const seconds = Number(stint.duration_seconds) || 0;
				let home = [], away = [];
				try { home = JSON.parse(stint.home_lineup_hash || '[]'); away = JSON.parse(stint.away_lineup_hash || '[]'); } catch { /* malformed lineup is ineligible */ }
				return sum + (seconds > 0 && validFive(home, roster, homeTeamId) && validFive(away, roster, awayTeamId) ? seconds : 0);
			}, 0);
			const carryForwardRotationComparison = compareStintsWithRotation(carryForwardStints, rotations, roster, homeTeamId, awayTeamId);
			const reconstructedActorAudit = auditReconstructedActorMembership(events,
				{ ...starters, lineupsByPeriod }, homeTeamId, awayTeamId);
			const rotationSecondsByPlayer = new Map(), rotationSecondsByTeam = new Map();
			for (const interval of rotations) {
				const seconds = (interval.out - interval.in) / 10;
				const key = `${interval.teamId}:${interval.id}`;
				rotationSecondsByPlayer.set(key, (rotationSecondsByPlayer.get(key) || 0) + seconds);
				rotationSecondsByTeam.set(interval.teamId, (rotationSecondsByTeam.get(interval.teamId) || 0) + seconds);
			}
			for (const player of roster) {
				const rotationSeconds = rotationSecondsByPlayer.get(`${player.teamId}:${player.id}`);
				if (rotationSeconds === undefined || !Number.isFinite(player.boxMinutes)) continue;
				rotationPlayerMinuteErrors.push(Math.abs(rotationSeconds - player.boxMinutes * 60));
			}
			let stintHome = 0, stintAway = 0, totalDuration = 0, exactFiveSeconds = 0, actorChecks = 0, outsideRotation = 0;
			const exactFiveSecondsByPeriod = new Map();
			const lineupAnomalies = [];
			for (const stint of stints) {
				stintHome += Number(stint.home_pts) || 0;
				stintAway += Number(stint.away_pts) || 0;
				const seconds = Number(stint.duration_seconds) || 0;
				totalDuration += seconds;
				let home = [], away = [];
				try { home = JSON.parse(stint.home_lineup_hash || '[]'); away = JSON.parse(stint.away_lineup_hash || '[]'); } catch { /* malformed lineup fails closed */ }
				if (validFive(home, roster, homeTeamId) && validFive(away, roster, awayTeamId) && seconds > 0) {
					exactFiveSeconds += seconds;
					exactFiveSecondsByPeriod.set(Number(stint.period), (exactFiveSecondsByPeriod.get(Number(stint.period)) || 0) + seconds);
				} else if (seconds > 0) {
					lineupAnomalies.push({ period: Number(stint.period), startClock: stint.start_clock, endClock: stint.end_clock,
						durationSeconds: seconds, homeLineup: home, awayLineup: away,
						homeRosterValid: validFive(home, roster, homeTeamId), awayRosterValid: validFive(away, roster, awayTeamId) });
				}
			}
			const periodStartComparisons = comparePeriodStarts(events, starters, rotations, homeTeamId, awayTeamId);
			const stintRotationComparison = compareStintsWithRotation(stints, rotations, roster, homeTeamId, awayTeamId);
			for (const event of events) {
				if (![1, 2, 3, 4, 5, 10].includes(Number(event.event_type))) continue;
				const id = String(event.player_id ?? '');
				if (!id || id === '0' || !roster.some((p) => p.id === id)) continue;
				const period = Number(event.period), remaining = Number(event.seconds_remaining);
				const length = period <= 4 ? 720 : 300;
				const elapsed = (period <= 4 ? (period - 1) * 720 : 4 * 720 + (period - 5) * 300) + length - remaining;
				const intervals = rotations.filter((r) => r.id === id && r.teamId === String(event.team_id));
				if (!intervals.length) continue;
				actorChecks++;
				if (!intervals.some((r) => r.in / 10 <= elapsed + 1 && r.out / 10 >= elapsed - 1)) outsideRotation++;
			}
			const periods = [...new Set(events.map((event) => Number(event.period)))];
			const expectedDuration = periods.reduce((sum, period) => sum + (period <= 4 ? 720 : 300), 0);
			for (const teamId of [homeTeamId, awayTeamId]) {
				rotationTeamMinuteErrors.push(Math.abs((rotationSecondsByTeam.get(teamId) || 0) - expectedDuration * 5));
			}
			const periodCoverage = periods.map((period) => {
				const expectedSeconds = period <= 4 ? 720 : 300;
				const trustedSeconds = exactFiveSecondsByPeriod.get(period) || 0;
				return { period, expectedSeconds, trustedFiveSeconds: trustedSeconds,
					coveragePct: Number((100 * trustedSeconds / expectedSeconds).toFixed(2)) };
			});
			games.push({ gameId: String(gameId), source: sourcePath === override ? 'nba-cdn-override' : 'cached-pbp',
				actions: getActions(raw).length, events: events.length, stints: stints.length,
				scoreMatches: Number(terminal?.home_score) === Number(game.home_score) && Number(terminal?.away_score) === Number(game.away_score),
				stintScoreMatches: stintHome === Number(game.home_score) && stintAway === Number(game.away_score),
				durationMatches: totalDuration === expectedDuration, totalDurationSeconds: totalDuration,
				positiveDurationExactFiveSeconds: exactFiveSeconds,
				lineupCoveragePct: expectedDuration > 0 ? Number((100 * exactFiveSeconds / expectedDuration).toFixed(2)) : null,
				rosteredPlayerActionEventsChecked: actorChecks, actorsOutsideRotationIntervals: outsideRotation,
				reconstructedActorEventsChecked: reconstructedActorAudit.checked,
				reconstructedActorLineupMismatches: reconstructedActorAudit.mismatches,
				periodLineupsSeeded: Object.keys(lineupsByPeriod), periodCoverage,
				carryForwardOnly: { exactFiveSeconds: carryForwardExactFiveSeconds,
					exactFiveExposurePct: expectedDuration > 0 ? Number((100 * carryForwardExactFiveSeconds / expectedDuration).toFixed(3)) : null,
					actorEventsChecked: carryForwardActorAudit.checked, actorLineupMismatches: carryForwardActorAudit.mismatches,
					rotationMatchedLineupSides: carryForwardRotationComparison.lineupSidesMatched,
					rotationComparedLineupSides: carryForwardRotationComparison.lineupSidesCompared,
					rotationMismatchStints: carryForwardRotationComparison.stintsWithRotationMismatch,
					rotationMismatchSeconds: carryForwardRotationComparison.secondsInRotationMismatchStints },
				lineupAnomalies,
				periodStartComparisons, periodStartMismatches: periodStartComparisons.filter((row) => !row.matches).length,
				stintRotationComparison });
		}
		const totalExpectedSeconds = games.reduce((sum, game) => sum + game.totalDurationSeconds, 0);
		const totalTrustedFiveSeconds = games.reduce((sum, game) => sum + game.positiveDurationExactFiveSeconds, 0);
		const secondsInRotationMismatchStints = games.reduce((sum, game) => sum + game.stintRotationComparison.secondsInRotationMismatchStints, 0);
		const rotationVerifiedFiveSeconds = Math.max(0, totalTrustedFiveSeconds - secondsInRotationMismatchStints);
		return { auditVersion: 'nba-pbp-rotation-sample-v2', sampleId: sample.sampleId,
			gameCount: games.length, sourceCompleteGames: games.filter((g) => g.events > 0).length,
			scoreMatches: games.filter((g) => g.scoreMatches).length,
			stintScoreMatches: games.filter((g) => g.stintScoreMatches).length,
			durationMatches: games.filter((g) => g.durationMatches).length,
			rosteredPlayerActionEventsChecked: games.reduce((n, g) => n + g.rosteredPlayerActionEventsChecked, 0),
			actorsOutsideRotationIntervals: games.reduce((n, g) => n + g.actorsOutsideRotationIntervals, 0),
			reconstructedActorEventsChecked: games.reduce((n, g) => n + g.reconstructedActorEventsChecked, 0),
			reconstructedActorLineupMismatches: games.reduce((n, g) => n + g.reconstructedActorLineupMismatches, 0),
			rotationPlayerMinuteComparisons: rotationPlayerMinuteErrors.length,
			rotationPlayerMinuteMaeSeconds: rotationPlayerMinuteErrors.length
				? Number((rotationPlayerMinuteErrors.reduce((sum, value) => sum + value, 0) / rotationPlayerMinuteErrors.length).toFixed(2)) : null,
			rotationPlayerMinuteMaxErrorSeconds: rotationPlayerMinuteErrors.length ? Number(Math.max(...rotationPlayerMinuteErrors).toFixed(2)) : null,
			rotationTeamMinuteComparisons: rotationTeamMinuteErrors.length,
			rotationTeamMinuteMaxErrorSeconds: rotationTeamMinuteErrors.length ? Number(Math.max(...rotationTeamMinuteErrors).toFixed(2)) : null,
			totalExpectedSeconds, totalTrustedFiveSeconds,
			trustedFiveOnFiveExposurePct: totalExpectedSeconds > 0 ? Number((100 * totalTrustedFiveSeconds / totalExpectedSeconds).toFixed(2)) : null,
			rotationVerifiedFiveSeconds,
			rotationVerifiedFiveOnFiveExposurePct: totalExpectedSeconds > 0 ? Number((100 * rotationVerifiedFiveSeconds / totalExpectedSeconds).toFixed(4)) : null,
			gamesAtOrAbove95PctLineupCoverage: games.filter((g) => g.lineupCoveragePct !== null && g.lineupCoveragePct >= 95).length,
			gamesBelow95PctLineupCoverage: games.filter((g) => g.lineupCoveragePct !== null && g.lineupCoveragePct < 95).map((g) => g.gameId),
			periodStartSideComparisons: games.reduce((n, g) => n + g.periodStartComparisons.length, 0),
			periodStartSideMismatches: games.reduce((n, g) => n + g.periodStartMismatches, 0),
			stintRotationSidesCompared: games.reduce((n, g) => n + g.stintRotationComparison.lineupSidesCompared, 0),
			stintRotationSidesMatched: games.reduce((n, g) => n + g.stintRotationComparison.lineupSidesMatched, 0),
			stintRotationSidesMismatched: games.reduce((n, g) => n + g.stintRotationComparison.lineupSidesMismatched, 0),
			stintRotationSidesWithoutOfficialFive: games.reduce((n, g) => n + g.stintRotationComparison.midpointWithoutFive, 0),
			stintsWithRotationMismatch: games.reduce((n, g) => n + g.stintRotationComparison.stintsWithRotationMismatch, 0),
			secondsInRotationMismatchStints,
			stintRotationLineupCoveragePct: (() => { const compared = games.reduce((n, g) => n + g.stintRotationComparison.lineupSidesCompared, 0); const matched = games.reduce((n, g) => n + g.stintRotationComparison.lineupSidesMatched, 0); return compared ? Number((100 * matched / compared).toFixed(3)) : null; })(),
			carryForwardExactFiveSeconds: games.reduce((n, g) => n + g.carryForwardOnly.exactFiveSeconds, 0),
			carryForwardExactFiveExposurePct: totalExpectedSeconds > 0 ? Number((100 * games.reduce((n, g) => n + g.carryForwardOnly.exactFiveSeconds, 0) / totalExpectedSeconds).toFixed(3)) : null,
			carryForwardActorEventsChecked: games.reduce((n, g) => n + g.carryForwardOnly.actorEventsChecked, 0),
			carryForwardActorLineupMismatches: games.reduce((n, g) => n + g.carryForwardOnly.actorLineupMismatches, 0),
			carryForwardRotationMatchedLineupSides: games.reduce((n, g) => n + g.carryForwardOnly.rotationMatchedLineupSides, 0),
			carryForwardRotationComparedLineupSides: games.reduce((n, g) => n + g.carryForwardOnly.rotationComparedLineupSides, 0),
			carryForwardRotationMismatchStints: games.reduce((n, g) => n + g.carryForwardOnly.rotationMismatchStints, 0),
			carryForwardRotationMismatchSeconds: games.reduce((n, g) => n + g.carryForwardOnly.rotationMismatchSeconds, 0),
			gameReports: games };
	} finally { db.close(); }
}

const sampleManifest = path.resolve(process.argv[2] || 'scripts/nba_rotation_sample_2026_27.json');
const sourceAuditDir = (process.argv[3] || 'data/raw/nba/pbp-source-audit/2026-11-29-expanded-success,data/raw/nba/pbp-source-audit/2026-11-29-remaining-cdn')
	.split(',').map((directory) => path.resolve(directory.trim()));
const databasePath = path.resolve(process.argv[4] || 'data/SQL/NBA.sqlite');
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
	console.log(JSON.stringify(await auditNbaPbpRotationSample({ sampleManifest, sourceAuditDir, databasePath }), null, 2));
}
