#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/** Normalize names for conservative same-game matching. */
export function normalizeBnxtName(value) {
	return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Convert provider minute values to seconds without rounding. */
export function parseBnxtMinuteSeconds(value) {
	if (value === null || value === undefined || value === '') return null;
	if (typeof value === 'number' && Number.isFinite(value)) return value * 60;
	const text = String(value).trim();
	const clock = text.match(/^(\d+):(\d{1,2})$/);
	if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
	const numeric = Number(text);
	return Number.isFinite(numeric) && numeric >= 0 ? numeric * 60 : null;
}

function fullName(player) {
	return [player?.first_name ?? player?.firstName, player?.last_name ?? player?.familyName]
		.filter(Boolean).join(' ').trim() || String(player?.name ?? player?.playerName ?? '');
}

function uniqueFibaMatch(player, roster) {
	const target = normalizeBnxtName(fullName(player));
	let matches = roster.filter((entry) => normalizeBnxtName(fullName(entry)) === target);
	if (matches.length !== 1) {
		const parts = String(fullName(player)).trim().split(/\s+/);
		const initial = normalizeBnxtName(parts[0])[0] || '';
		const surname = normalizeBnxtName(parts.at(-1));
		matches = roster.filter((entry) => {
			const entryParts = String(fullName(entry)).trim().split(/\s+/);
			return (normalizeBnxtName(entryParts[0])[0] || '') === initial
				&& normalizeBnxtName(entryParts.at(-1)) === surname;
		});
	}
	return matches.length === 1 ? matches[0] : null;
}

/** Reconcile a game’s official Sportpress box, retained local box, and FIBA PBP roster minutes. */
export function reconcileBnxtMinutes({ officialPlayers, localPlayers, fibaRoster }) {
	return officialPlayers.map((official) => {
		const officialName = fullName(official.player ?? official);
		const normalized = normalizeBnxtName(officialName);
		const localMatches = localPlayers.filter((local) => normalizeBnxtName(local.playerName ?? local.player_name ?? local.name) === normalized);
		const local = localMatches.length === 1 ? localMatches[0] : null;
		const fiba = uniqueFibaMatch(official.player ?? official, fibaRoster);
		const officialSeconds = parseBnxtMinuteSeconds(official.minute);
		const localSeconds = parseBnxtMinuteSeconds(local?.statistics?.min ?? local?.min);
		const fibaSeconds = parseBnxtMinuteSeconds(fiba?.sMinutes);
		return {
			playerName: officialName,
			officialPlayerId: official.player?.id ?? official.player_id ?? null,
			teamName: official.teamName ?? null,
			officialMinute: official.minute ?? null,
			localMinute: local?.statistics?.min ?? local?.min ?? null,
			fibaMinute: fiba?.sMinutes ?? null,
			fibaPlayerNumber: fiba?.pno ?? null,
			fibaJersey: fiba?.shirtNumber ?? null,
			localMatchCount: localMatches.length,
			missingFromLocalBox: localMatches.length === 0,
			fibaMatchCount: fiba ? 1 : 0,
			officialMinusLocalSeconds: officialSeconds !== null && localSeconds !== null ? officialSeconds - localSeconds : null,
			officialMinusFibaSeconds: officialSeconds !== null && fibaSeconds !== null ? officialSeconds - fibaSeconds : null,
		};
	});
}

function fibaRosterForGame(payload) {
	return Object.values(payload?.data?.tm ?? {}).flatMap((team) => Object.values(team?.pl ?? {}));
}

function flattenOfficialPlayers(payload) {
	return (payload?.data ?? []).flatMap((team) => (team.players ?? []).map((row) => ({
		...row,
		teamName: team.team?.name ?? null,
	})));
}

const officialToLocalStats = {
	pts: (player) => player.points,
	fgm: (player) => Number(player.two_point_made ?? 0) + Number(player.three_point_made ?? 0),
	fga: (player) => Number(player.two_point_all ?? 0) + Number(player.three_point_all ?? 0),
	fg3m: (player) => player.three_point_made,
	fg3a: (player) => player.three_point_all,
	ftm: (player) => player.free_throw_made,
	fta: (player) => player.free_throw_all,
	oreb: (player) => player.offensive_rebound,
	dreb: (player) => player.defensive_rebound,
	reb: (player) => player.total_rebound,
	ast: (player) => player.assist,
	stl: (player) => player.steal,
	blk: (player) => player.block,
	tov: (player) => player.turnover,
	pf: (player) => player.foul,
	plus_minus: (player) => player.plusminus,
};

export function compareOfficialBoxStats(officialPlayers, localPlayers) {
	let matchedPlayerRows = 0;
	let missingLocalPlayers = 0;
	let duplicateLocalMatches = 0;
	const mismatches = [];
	for (const official of officialPlayers) {
		const providerPlayer = official.player ?? official;
		const officialName = fullName(providerPlayer);
		const matches = localPlayers.filter((local) => normalizeBnxtName(local.playerName ?? local.player_name ?? local.name) === normalizeBnxtName(officialName));
		if (matches.length !== 1) {
			if (matches.length === 0) missingLocalPlayers++;
			else duplicateLocalMatches++;
			continue;
		}
		matchedPlayerRows++;
		for (const [field, getOfficial] of Object.entries(officialToLocalStats)) {
			const actual = matches[0].statistics?.[field] ?? matches[0][field] ?? null;
			const officialValue = getOfficial(official);
			if (Number(actual ?? 0) !== Number(officialValue ?? 0)) mismatches.push({ playerName: officialName, field, official: officialValue, local: actual });
		}
	}
	return { officialPlayerRows: officialPlayers.length, matchedPlayerRows, missingLocalPlayers, duplicateLocalMatches,
		statFieldComparisons: matchedPlayerRows * Object.keys(officialToLocalStats).length, statMismatches: mismatches };
}

/** Read-only audit runner over preserved source captures; it does not modify canonical data. */
export async function auditBnxtBoxscorePbpMinutes({ captureDirectory, boxDirectory, pbpDirectory }) {
	const manifest = JSON.parse(await fs.readFile(path.join(captureDirectory, 'manifest.json'), 'utf8'));
	const games = [];
	for (const record of manifest.records) {
		if (record.status !== 200 || !record.file) throw new Error(`Official box capture unavailable: ${record.gameId}`);
		const officialText = await fs.readFile(record.file, 'utf8');
		const actualHash = createHash('sha256').update(officialText).digest('hex');
		if (actualHash !== record.sha256) throw new Error(`Official capture hash mismatch: ${record.gameId}`);
		const gameCode = record.gameId.split('_').at(-1);
		const officialPayload = JSON.parse(officialText);
		const localBox = JSON.parse(await fs.readFile(path.join(boxDirectory, `${gameCode}.json`), 'utf8'));
		const pbp = JSON.parse(await fs.readFile(path.join(pbpDirectory, `${record.gameId}.json`), 'utf8'));
		const localPlayers = [...(localBox.homeTeam?.players ?? []), ...(localBox.awayTeam?.players ?? [])];
		const rows = reconcileBnxtMinutes({ officialPlayers: flattenOfficialPlayers(officialPayload), localPlayers,
			fibaRoster: fibaRosterForGame(pbp) });
		const boxScoreReconciliation = compareOfficialBoxStats(flattenOfficialPlayers(officialPayload), localPlayers);
		games.push({ gameId: record.gameId, officialCaptureSha256: actualHash,
			officialPlayerRows: rows.length,
			rowsMissingFromLocalBox: rows.filter((row) => row.missingFromLocalBox).length,
			rowsWithLocalMinuteDisagreement: rows.filter((row) => row.officialMinusLocalSeconds !== null && row.officialMinusLocalSeconds !== 0).length,
			rowsWithFibaRosterMinute: rows.filter((row) => row.officialMinusFibaSeconds !== null).length,
			boxScoreReconciliation,
			rowsWithLargeLocalDisagreement: rows.filter((row) => row.officialMinusLocalSeconds !== null && Math.abs(row.officialMinusLocalSeconds) >= 60),
			rows });
	}
	return { auditVersion: 'bnxt-official-box-pbp-minutes-v1', capturedAt: manifest.capturedAt,
		source: manifest.source, games };
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const captureDirectory = path.resolve(process.argv[2] || 'data/raw/europe/pbp-source-audit/bnxt/2026-11-29');
	const boxDirectory = path.resolve(process.argv[3] || 'data/raw/europe/bnxt/2027');
	const pbpDirectory = path.resolve(process.argv[4] || 'data/raw/europe/pbp/bnxt/2027');
	const result = await auditBnxtBoxscorePbpMinutes({ captureDirectory, boxDirectory, pbpDirectory });
	await fs.writeFile('/tmp/bnxt-official-box-pbp-minute-audit.json', JSON.stringify(result, null, 2));
	console.log(JSON.stringify({ auditVersion: result.auditVersion, capturedAt: result.capturedAt,
		games: result.games.map(({ gameId, officialPlayerRows, rowsMissingFromLocalBox, rowsWithLocalMinuteDisagreement, rowsWithFibaRosterMinute, boxScoreReconciliation, rowsWithLargeLocalDisagreement, rows }) => ({
			gameId, officialPlayerRows, rowsMissingFromLocalBox, rowsWithLocalMinuteDisagreement, rowsWithFibaRosterMinute, boxScoreReconciliation,
			rowsWithLargeLocalDisagreement: rowsWithLargeLocalDisagreement.map(({ playerName, officialPlayerId, officialMinute, localMinute, fibaMinute, officialMinusLocalSeconds, officialMinusFibaSeconds }) => ({
				playerName, officialPlayerId, officialMinute, localMinute, fibaMinute, officialMinusLocalSeconds, officialMinusFibaSeconds
			})),
			unmatchedFiba: rows.filter((row) => row.fibaMatchCount === 0).map((row) => row.playerName),
		})), report: '/tmp/bnxt-official-box-pbp-minute-audit.json' }, null, 2));
}
