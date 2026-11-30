#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { extractEntityId, sortActionsChronologically } from '../src/scrapers/nbl/pbp/NblPbpTransformer.mjs';

function finite(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function teamBoxPossessionEstimate(row) {
	const fga = finite(row.field_goals_attempted);
	const fta = finite(row.free_throws_attempted);
	const oreb = finite(row.offensive_rebounds);
	const tov = finite(row.turnovers);
	if ([fga, fta, oreb, tov].some(value => value === null)) return null;
	return fga - oreb + tov + 0.44 * fta;
}

/** Inspect explicit provider possession rows and their paired box-score estimate. */
export function auditNblProviderPossessionFeed(rawPayload) {
	const data = rawPayload?.data || rawPayload;
	const actions = Array.isArray(data?.play_by_play) ? data.play_by_play : [];
	const teams = [data?.home_team, data?.away_team].filter(Boolean);
	const teamIds = new Set(teams.map(extractEntityId).filter(Boolean));
	const markerRows = actions.filter(action => String(action.action_type || '').toLowerCase() === 'possession');
	const counts = new Map([...teamIds].map(teamId => [teamId, 0]));
	const stateRunCounts = new Map([...teamIds].map(teamId => [teamId, 0]));
	let missingTeam = 0;
	let unknownTeam = 0;
	let actionIdMissing = 0;
	const actionIds = new Set();
	let duplicateSourceActionKeys = 0;
	let sourceEventIdMissing = 0;
	let periodClockMissing = 0;
	for (const marker of markerRows) {
		const teamId = extractEntityId(marker.team);
		if (!teamId) missingTeam++;
		else if (!teamIds.has(teamId)) unknownTeam++;
		else counts.set(teamId, (counts.get(teamId) || 0) + 1);
		const actionId = marker.action_id;
		if (actionId === undefined || actionId === null || actionId === '') actionIdMissing++;
		else {
			// Rosetta action IDs restart each period; period is part of the source identity.
			const sourceKey = `${String(marker.period)}:${String(actionId)}`;
			if (actionIds.has(sourceKey)) duplicateSourceActionKeys++;
			else actionIds.add(sourceKey);
		}
		if (![marker.eventId, marker.external_id].some(value => value !== undefined && value !== null && String(value).trim() !== '')) sourceEventIdMissing++;
		if (marker.period === undefined || marker.period === null || String(marker.period).trim() === ''
			|| marker.clock === undefined || marker.clock === null || String(marker.clock).trim() === '') periodClockMissing++;
	}
	const chronologicalMarkers = sortActionsChronologically(actions)
		.filter(action => String(action.action_type || '').toLowerCase() === 'possession');
	let consecutiveSameTeamMarkerPairs = 0;
	let stateRunCount = 0;
	let previousPeriod = null;
	let previousTeamId = null;
	for (let index = 1; index < chronologicalMarkers.length; index++) {
		if (extractEntityId(chronologicalMarkers[index - 1].team) === extractEntityId(chronologicalMarkers[index].team)) {
			consecutiveSameTeamMarkerPairs++;
		}
	}
	for (const marker of chronologicalMarkers) {
		const period = String(marker.period ?? '');
		const teamId = extractEntityId(marker.team);
		if (!teamId) {
			previousPeriod = period;
			previousTeamId = null;
			continue;
		}
		if (period !== previousPeriod || teamId !== previousTeamId) {
			stateRunCount++;
			stateRunCounts.set(teamId, (stateRunCounts.get(teamId) || 0) + 1);
		}
		previousPeriod = period;
		previousTeamId = teamId;
	}
	const boxSourceRows = Array.isArray(data?.calculated_team_statistics)
		? data.calculated_team_statistics : data?.team_match_statistics;
	const boxRows = Array.isArray(boxSourceRows)
		? boxSourceRows.filter(row => String(row.period) === '0') : [];
	const boxEstimates = new Map();
	for (const row of boxRows) {
		const teamId = extractEntityId(row.team);
		const estimate = teamBoxPossessionEstimate(row);
		if (teamId && estimate !== null) boxEstimates.set(teamId, estimate);
	}
	const paired = teams.map(team => {
		const teamId = extractEntityId(team);
		const markerCount = counts.get(teamId) ?? 0;
		const providerStateRunCount = stateRunCounts.get(teamId) ?? 0;
		const boxEstimate = boxEstimates.get(teamId) ?? null;
		return {
			teamId,
			teamName: team.name || null,
			providerMarkerCount: markerCount,
			providerStateRunCount,
			boxEstimate,
			markerMinusBoxEstimate: boxEstimate === null ? null : markerCount - boxEstimate,
			stateRunMinusBoxEstimate: boxEstimate === null ? null : providerStateRunCount - boxEstimate,
		};
	});
	return {
		teamIds: [...teamIds],
		markerCount: markerRows.length,
		stateRunCount,
		missingTeam,
		unknownTeam,
		actionIdMissing,
		duplicateSourceActionKeys,
		sourceEventIdMissing,
		periodClockMissing,
		consecutiveSameTeamMarkerPairs,
		paired,
		stateRunCounts: Object.fromEntries(stateRunCounts),
	};
}

function locatePayload(rawRoot, season, gameId) {
	const candidates = [
		path.join(rawRoot, 'pbp', String(season), `${gameId}.json`),
		path.join(rawRoot, String(season), `${gameId}.json`),
	];
	return candidates.find(candidate => fs.existsSync(candidate)) || null;
}

/** Read-only season audit; the paired box estimator is diagnostic, not possession truth. */
export function auditNblProviderPossessions(databasePath, rawRoot, season = '2026') {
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
			const audit = auditNblProviderPossessionFeed(raw);
			reports.push({ gameId: String(game.id), payloadPath, status: 'audited', ...audit });
		}
		const pairs = reports.flatMap(report => report.status === 'audited' ? report.paired : [])
			.filter(row => row.markerMinusBoxEstimate !== null);
		const allSides = reports.flatMap(report => report.status === 'audited' ? report.paired : []);
		const residuals = pairs.map(row => row.markerMinusBoxEstimate);
		const statePairs = allSides.filter(row => row.stateRunMinusBoxEstimate !== null);
		const stateResiduals = statePairs.map(row => row.stateRunMinusBoxEstimate);
		const absolute = residuals.map(Math.abs).sort((a, b) => a - b);
		const middle = Math.floor(absolute.length / 2);
		const medianAbsoluteError = absolute.length % 2
			? absolute[middle]
			: (absolute[middle - 1] + absolute[middle]) / 2;
		const stateAbsolute = stateResiduals.map(Math.abs).sort((a, b) => a - b);
		const stateMiddle = Math.floor(stateAbsolute.length / 2);
		const medianAbsoluteStateError = stateAbsolute.length % 2
			? stateAbsolute[stateMiddle]
			: (stateAbsolute[stateMiddle - 1] + stateAbsolute[stateMiddle]) / 2;
		return {
			season: String(season),
			finalGames: games.length,
			auditedGames: reports.filter(report => report.status === 'audited').length,
			missingPayloadGames: reports.filter(report => report.status === 'missing_raw_payload').map(report => report.gameId),
			providerMarkerCount: reports.reduce((sum, report) => sum + (report.markerCount || 0), 0),
			providerStateRunCount: reports.reduce((sum, report) => sum + (report.stateRunCount || 0), 0),
			teamSidesWithPairedBoxEstimate: residuals.length,
			teamSidesWithoutPairedBoxEstimate: allSides.length - residuals.length,
			markerVsBoxEstimate: residuals.length ? {
				mae: residuals.reduce((sum, value) => sum + Math.abs(value), 0) / residuals.length,
				meanSignedDifference: residuals.reduce((sum, value) => sum + value, 0) / residuals.length,
				medianAbsoluteError,
				maxAbsoluteError: absolute.at(-1),
				within5Possessions: residuals.filter(value => Math.abs(value) <= 5).length,
				within10Possessions: residuals.filter(value => Math.abs(value) <= 10).length,
			} : null,
			stateRunsVsBoxEstimate: stateResiduals.length ? {
				mae: stateResiduals.reduce((sum, value) => sum + Math.abs(value), 0) / stateResiduals.length,
				meanSignedDifference: stateResiduals.reduce((sum, value) => sum + value, 0) / stateResiduals.length,
				medianAbsoluteError: medianAbsoluteStateError,
				maxAbsoluteError: Math.max(...stateAbsolute),
				within5Possessions: stateResiduals.filter(value => Math.abs(value) <= 5).length,
				within10Possessions: stateResiduals.filter(value => Math.abs(value) <= 10).length,
			} : null,
			markerIntegrity: {
				missingTeam: reports.reduce((sum, report) => sum + (report.missingTeam || 0), 0),
				unknownTeam: reports.reduce((sum, report) => sum + (report.unknownTeam || 0), 0),
				actionIdMissing: reports.reduce((sum, report) => sum + (report.actionIdMissing || 0), 0),
				duplicateSourceActionKeys: reports.reduce((sum, report) => sum + (report.duplicateSourceActionKeys || 0), 0),
				sourceEventIdMissing: reports.reduce((sum, report) => sum + (report.sourceEventIdMissing || 0), 0),
				periodClockMissing: reports.reduce((sum, report) => sum + (report.periodClockMissing || 0), 0),
				consecutiveSameTeamMarkerPairs: reports.reduce((sum, report) => sum + (report.consecutiveSameTeamMarkerPairs || 0), 0),
			},
			reports,
		};
	} finally {
		db.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const databasePath = process.argv[2] || 'data/SQL/NBL.sqlite';
	const season = process.argv[3] || '2026';
	const rawRoot = process.argv[4] || 'data/raw/nbl';
	const report = auditNblProviderPossessions(databasePath, rawRoot, season);
	const outliers = report.reports.flatMap(game => game.paired || [])
		.filter(side => side.markerMinusBoxEstimate !== null && Math.abs(side.markerMinusBoxEstimate) > 10)
		.map(side => ({ gameId: report.reports.find(game => game.paired?.includes(side))?.gameId, ...side }));
	console.log(JSON.stringify({ ...report, reports: undefined, sidesOver10PossessionDifference: outliers }, null, 2));
}
