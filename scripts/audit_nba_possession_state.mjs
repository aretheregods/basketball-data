#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/** Count possession-team state runs, resetting at each period and ignoring null/zero markers. */
export function countNbaPossessionStateRuns(actions, homeTeamId, awayTeamId) {
	const teamIds = [String(homeTeamId), String(awayTeamId)];
	const counts = new Map(teamIds.map((teamId) => [teamId, 0]));
	const byPeriod = new Map();
	let rowsWithPossessionState = 0;
	for (const action of actions) {
		if (action.possession !== undefined && action.possession !== null) rowsWithPossessionState++;
		const period = Number(action.period);
		if (!byPeriod.has(period)) byPeriod.set(period, []);
		byPeriod.get(period).push(action);
	}
	for (const periodActions of byPeriod.values()) {
		let previousTeam = null;
		for (const action of periodActions) {
			const state = action.possession === null || action.possession === undefined ? null : String(action.possession);
			if (!teamIds.includes(state)) continue;
			if (state !== previousTeam) counts.set(state, counts.get(state) + 1);
			previousTeam = state;
		}
	}
	return { counts: Object.fromEntries(counts), total: [...counts.values()].reduce((sum, count) => sum + count, 0),
		rowsWithPossessionState, eventCount: actions.length };
}

/** Compute the paired box-score possession proxy; this is an estimate, not observed possessions. */
export function estimateNbaBoxPossessions(teamRows) {
	return teamRows.reduce((total, row) => total + Number(row.fga) - Number(row.oreb)
		+ Number(row.tov) + 0.44 * Number(row.fta), 0);
}

async function findCapture(directory, gameId) {
	for (const name of [`nba-cdn-${gameId}.json`, `nba-cdn-${gameId}-status-200.json`]) {
		const candidate = path.join(directory, name);
		if (await fs.access(candidate).then(() => true).catch(() => false)) return candidate;
	}
	return null;
}

/** Compare provider possession-team state runs with the paired box formula without writing database rows. */
export async function auditNbaPossessionState({ sampleManifest, captureDirectories, databasePath }) {
	const manifest = JSON.parse(await fs.readFile(sampleManifest, 'utf8'));
	const directories = Array.isArray(captureDirectories) ? captureDirectories.map((dir) => path.resolve(dir))
		: String(captureDirectories).split(',').map((dir) => path.resolve(dir.trim())).filter(Boolean);
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		const games = [];
		for (const gameIdValue of manifest.gameIds) {
			const gameId = String(gameIdValue);
			let capturePath = null;
			for (const directory of directories) {
				capturePath = await findCapture(directory, gameId);
				if (capturePath) break;
			}
			if (!capturePath) throw new Error(`No official NBA CDN capture found for ${gameId}`);
			const body = await fs.readFile(capturePath, 'utf8');
			const payload = JSON.parse(body);
			const actions = payload?.game?.actions;
			if (!Array.isArray(actions) || actions.length === 0) throw new Error(`Empty NBA CDN action feed for ${gameId}`);
			const game = db.prepare('SELECT home_team_id,away_team_id FROM games WHERE id=?').get(gameId);
			if (!game) throw new Error(`No canonical game row for ${gameId}`);
			const state = countNbaPossessionStateRuns(actions, game.home_team_id, game.away_team_id);
			const teamRows = db.prepare('SELECT team_id,fga,oreb,tov,fta FROM team_game_stats WHERE game_id=?').all(gameId);
			if (teamRows.length !== 2) throw new Error(`Expected two paired team box rows for ${gameId}; found ${teamRows.length}`);
			const boxFormula = estimateNbaBoxPossessions(teamRows);
			games.push({ gameId, source: 'nba-cdn', sourceSha256: createHash('sha256').update(body).digest('hex'),
				eventCount: state.eventCount, possessionStateCoveragePct: Number((100 * state.rowsWithPossessionState / state.eventCount).toFixed(2)),
				stateRunsByTeam: state.counts, providerStateRunTotal: state.total,
				pairedBoxFormulaEstimate: Number(boxFormula.toFixed(2)),
				difference: Number((state.total - boxFormula).toFixed(2)) });
		}
		const absoluteDifferences = games.map((game) => Math.abs(game.difference)).sort((a, b) => a - b);
		const median = absoluteDifferences.length % 2
			? absoluteDifferences[Math.floor(absoluteDifferences.length / 2)]
			: (absoluteDifferences[absoluteDifferences.length / 2 - 1] + absoluteDifferences[absoluteDifferences.length / 2]) / 2;
		return { auditVersion: 'nba-possession-state-v1', sampleId: manifest.sampleId, gameCount: games.length,
			gamesWithCompletePossessionState: games.filter((game) => game.possessionStateCoveragePct === 100).length,
			meanAbsoluteDifference: Number((absoluteDifferences.reduce((sum, value) => sum + value, 0) / games.length).toFixed(2)),
			medianAbsoluteDifference: Number(median.toFixed(2)),
			maxAbsoluteDifference: Number(Math.max(...absoluteDifferences).toFixed(2)),
			gamesWithinOnePossession: absoluteDifferences.filter((value) => value <= 1).length,
			gamesWithinTwoPossessions: absoluteDifferences.filter((value) => value <= 2).length,
			interpretation: 'Possession-team state runs are a provider-derived candidate count, not a unique possession ID or accepted measured possession total. The paired box formula is also an estimate. Keep RAPM possession inputs blocked pending event-boundary review and an independent reference.',
			games };
	} finally { db.close(); }
}

const args = process.argv.slice(2);
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
	const sampleManifest = path.resolve(args[0] || 'scripts/nba_rotation_sample_2026_27.json');
	const captureDirectories = (args[1] || 'data/raw/nba/pbp-source-audit/2026-11-29-expanded-success,data/raw/nba/pbp-source-audit/2026-11-29-remaining-cdn')
		.split(',').map((directory) => path.resolve(directory.trim()));
	const databasePath = path.resolve(args[2] || 'data/SQL/NBA.sqlite');
	console.log(JSON.stringify(await auditNbaPossessionState({ sampleManifest, captureDirectories, databasePath }), null, 2));
}
