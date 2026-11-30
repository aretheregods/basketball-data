#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function numeric(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/** Inventory shot context fields without interpreting or repairing source coordinates. */
export function auditNblShotContextFeed(rawPayload) {
	const data = rawPayload?.data || rawPayload;
	const actions = Array.isArray(data?.play_by_play) ? data.play_by_play : [];
	const shots = actions.filter(action => ['2pt', '3pt'].includes(String(action.action_type || '').toLowerCase()));
	const xs = [];
	const ys = [];
	const subtypes = {};
	const sourceProviders = {};
	const twoPointSideCounts = {};
	let coordinatePairs = 0;
	let coordinatePartials = 0;
	let shooters = 0;
	let outcomes = 0;
	let shotClocks = 0;
	let distances = 0;
	let defenderAttribution = 0;
	for (const shot of shots) {
		const subtype = String(shot.sub_type || 'unspecified');
		subtypes[subtype] = (subtypes[subtype] || 0) + 1;
		const sourceProvider = String(shot.source_provider || 'missing');
		sourceProviders[sourceProvider] = (sourceProviders[sourceProvider] || 0) + 1;
		const x = numeric(shot.coordinates?.x);
		const y = numeric(shot.coordinates?.y);
		if (String(shot.action_type || '').toLowerCase() === '2pt' && x !== null) {
			const teamId = shot.team?.id || shot.team || 'missing-team';
			const period = String(shot.period ?? 'missing-period');
			const key = `${teamId}:${period}`;
			twoPointSideCounts[key] ||= { teamId: String(teamId), period, leftHalf: 0, rightHalf: 0 };
			twoPointSideCounts[key][x < 50 ? 'leftHalf' : 'rightHalf']++;
		}
		if (x !== null) xs.push(x);
		if (y !== null) ys.push(y);
		if (x !== null && y !== null) coordinatePairs++;
		else if (x !== null || y !== null) coordinatePartials++;
		if (shot.player?.id || shot.personId || shot.playerId) shooters++;
		if (typeof shot.success === 'boolean') outcomes++;
		if (numeric(shot.shot_clock) !== null) shotClocks++;
		if (numeric(shot.distance) !== null) distances++;
		if (shot.defender || shot.defender_id || shot.defenderId || shot.opponent_player) defenderAttribution++;
	}
	return {
		shotAttempts: shots.length,
		coordinatePairs,
		coordinatePartials,
		coordinateMissing: shots.length - coordinatePairs - coordinatePartials,
		coordinateRange: xs.length && ys.length ? {
			x: [Math.min(...xs), Math.max(...xs)],
			y: [Math.min(...ys), Math.max(...ys)],
		} : null,
		shooterAttributed: shooters,
		outcomeAttributed: outcomes,
		shotClockAvailable: shotClocks,
		distanceAvailable: distances,
		directDefenderAttribution: defenderAttribution,
		subtypes,
		sourceProviders,
		twoPointSideCounts: Object.values(twoPointSideCounts),
	};
}

function locatePayload(rawRoot, season, gameId) {
	const candidates = [
		path.join(rawRoot, 'pbp', String(season), `${gameId}.json`),
		path.join(rawRoot, String(season), `${gameId}.json`),
	];
	return candidates.find(candidate => fs.existsSync(candidate)) || null;
}

/** Read-only shot-context field coverage by final game. */
export function auditNblShotContext(databasePath, rawRoot, season = '2026') {
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const games = db.prepare(`SELECT id FROM games WHERE season_id=? AND game_state='final' ORDER BY id`).all(String(season));
		const reports = [];
		for (const game of games) {
			const payloadPath = locatePayload(rawRoot, season, String(game.id));
			if (!payloadPath) {
				reports.push({ gameId: String(game.id), status: 'missing_raw_payload' });
				continue;
			}
			const raw = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
			reports.push({ gameId: String(game.id), status: 'audited', ...auditNblShotContextFeed(raw) });
		}
		const totals = reports.filter(report => report.status === 'audited').reduce((result, report) => {
			for (const field of ['shotAttempts', 'coordinatePairs', 'coordinatePartials', 'coordinateMissing', 'shooterAttributed', 'outcomeAttributed', 'shotClockAvailable', 'distanceAvailable', 'directDefenderAttribution']) {
				result[field] += report[field];
			}
		for (const [subtype, count] of Object.entries(report.subtypes)) result.subtypes[subtype] = (result.subtypes[subtype] || 0) + count;
		for (const [sourceProvider, count] of Object.entries(report.sourceProviders)) result.sourceProviders[sourceProvider] = (result.sourceProviders[sourceProvider] || 0) + count;
			return result;
		}, {
			shotAttempts: 0, coordinatePairs: 0, coordinatePartials: 0, coordinateMissing: 0,
			shooterAttributed: 0, outcomeAttributed: 0, shotClockAvailable: 0,
			distanceAvailable: 0, directDefenderAttribution: 0, subtypes: {}, sourceProviders: {},
		});
		const coordinateSamples = reports.filter(report => report.status === 'audited' && report.coordinateRange);
		let gamesWithOppositeQ1Sides = 0;
		let gamesWithQ3SideSwitch = 0;
		let gamesWithSideSample = 0;
		for (const report of reports) {
			if (report.status !== 'audited') continue;
			const sideByTeamPeriod = new Map(report.twoPointSideCounts.map(row => [`${row.teamId}:${row.period}`, row]));
			const teams = [...new Set(report.twoPointSideCounts.map(row => row.teamId))];
			if (teams.length !== 2) continue;
			const dominant = (teamId, period) => {
				const row = sideByTeamPeriod.get(`${teamId}:${period}`);
				if (!row || row.leftHalf + row.rightHalf < 3 || row.leftHalf === row.rightHalf) return null;
				return row.leftHalf > row.rightHalf ? 'left' : 'right';
			};
			const q1 = teams.map(teamId => dominant(teamId, '1'));
			const q3 = teams.map(teamId => dominant(teamId, '3'));
			if (q1.some(side => side === null) || q3.some(side => side === null)) continue;
			gamesWithSideSample++;
			if (q1[0] !== q1[1]) gamesWithOppositeQ1Sides++;
			if (q3[0] !== q1[0] && q3[1] !== q1[1]) gamesWithQ3SideSwitch++;
		}
		return {
			season: String(season),
			finalGames: games.length,
			auditedGames: reports.filter(report => report.status === 'audited').length,
			missingPayloadGames: reports.filter(report => report.status === 'missing_raw_payload').map(report => report.gameId),
			totals,
			coordinateSidePattern: {
				gamesWithAtLeastThreeTwoPointAttemptsPerTeamInQ1AndQ3: gamesWithSideSample,
				gamesWithTeamsOnOppositeXHalvesInQ1: gamesWithOppositeQ1Sides,
				gamesWithBothTeamsSwitchingXHalvesByQ3: gamesWithQ3SideSwitch,
				interpretation: 'Diagnostic only: test whether x behaves as a fixed global court axis or remains team-anchored across the halftime ends switch.',
			},
			coordinateEnvelope: coordinateSamples.length ? {
				x: [Math.min(...coordinateSamples.map(report => report.coordinateRange.x[0])), Math.max(...coordinateSamples.map(report => report.coordinateRange.x[1]))],
				y: [Math.min(...coordinateSamples.map(report => report.coordinateRange.y[0])), Math.max(...coordinateSamples.map(report => report.coordinateRange.y[1]))],
			} : null,
		};
	} finally {
		db.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const databasePath = process.argv[2] || 'data/SQL/NBL.sqlite';
	const season = process.argv[3] || '2026';
	const rawRoot = process.argv[4] || 'data/raw/nbl';
	console.log(JSON.stringify(auditNblShotContext(databasePath, rawRoot, season), null, 2));
}
