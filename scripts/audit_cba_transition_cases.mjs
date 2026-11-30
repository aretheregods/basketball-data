#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { classifyCbaText, resolveCbaRosterPlayer } from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';
import { auditCbaLineupMinutes } from './audit_cba_lineup_minutes.mjs';

/**
 * Adds provider-native starter, player-minute, and substitution evidence to the most
 * overcovered 5v5 player-game cases. This is diagnostic only and never repairs lineups.
 * @param {import('node:sqlite').DatabaseSync} db - Open CBA database.
 * @param {string} season - Catalog season.
 * @param {string} rawDirectory - Directory of immutable normalized CBA PBP source captures.
 * @param {string} rawBoxDirectory - Directory of immutable provider box captures.
 * @param {number} limit - Maximum player-game cases to inspect.
 * @returns {{auditVersion: string, season: string, cases: Array<Record<string, unknown>>}}
 */
export function auditCbaTransitionCases(db, season, rawDirectory, rawBoxDirectory, limit = 20) {
	const minuteAudit = auditCbaLineupMinutes(db, season);
	const cases = minuteAudit.summary.topOvercoveredPlayerGames.slice(0, Math.max(0, limit)).map((row) => {
		const capturePath = path.join(rawDirectory, `${row.gameId}.json`);
		if (!fs.existsSync(capturePath)) return { ...row, captureAvailable: false };
		const capture = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
		const player = (Array.isArray(capture.players) ? capture.players : [])
			.find((candidate) => String(candidate.playerId) === row.playerId);
		if (!player) return { ...row, captureAvailable: true, playerSourceRowAvailable: false };
		const rosterInfo = new Map();
		for (const candidate of Array.isArray(capture.players) ? capture.players : []) {
			const alias = String(candidate?.cnAlias ?? '');
			if (!alias) continue;
			const aliases = rosterInfo.get(alias) ?? [];
			aliases.push({ side: candidate.side === 'away' ? 'away' : 'home', playerId: String(candidate.playerId ?? '') || null });
			rosterInfo.set(alias, aliases);
		}
		const boxCapturePath = path.join(rawBoxDirectory, `${row.gameId.split('_').at(-1)}.json`);
		const boxCapture = fs.existsSync(boxCapturePath)
			? JSON.parse(fs.readFileSync(boxCapturePath, 'utf8')) : null;
		const boxPlayer = [
			...(Array.isArray(boxCapture?.homeCounts) ? boxCapture.homeCounts : []),
			...(Array.isArray(boxCapture?.visitingCounts) ? boxCapture.visitingCounts : []),
		].find((candidate) => String(candidate.playerId) === row.playerId);
		const alias = String(player.cnAlias ?? '');
		const substitutionRows = [];
		const substitutionDiagnostics = {
			textRowsWithSubstitutionMarker: 0,
			classifiedRows: 0,
			unclassifiedRows: [],
			unresolvedIncomingNames: [],
			unresolvedOutgoingNames: [],
		};
		for (let index = 0; index < (Array.isArray(capture.events) ? capture.events.length : 0); index++) {
			const event = capture.events[index];
			const text = String(event.textualFormat ?? '').trim();
			const knownNames = Array.isArray(event.playerCNNames) ? event.playerCNNames.map(String) : [];
			const segments = classifyCbaText(text, knownNames);
			if (/换人|换下|换上|换入/.test(text)) {
				substitutionDiagnostics.textRowsWithSubstitutionMarker++;
				if (segments.some((segment) => segment.action === 'SUB')) {
					substitutionDiagnostics.classifiedRows++;
				} else {
					substitutionDiagnostics.unclassifiedRows.push({ index, text });
				}
			}
			for (const segment of segments) {
				if (segment.action !== 'SUB') continue;
				const rowTypeSide = Number(event.type) === 2 ? 'away' : 'home';
				const knownActorNames = Array.isArray(event.playerCNNames) ? event.playerCNNames.map(String) : [];
				const incoming = resolveCbaRosterPlayer(segment.player, rowTypeSide, rosterInfo, knownActorNames.includes(String(segment.player)));
				const outgoing = resolveCbaRosterPlayer(segment.secondary, incoming?.side ?? rowTypeSide, rosterInfo, knownActorNames.includes(String(segment.secondary)));
				if (segment.player && !incoming) substitutionDiagnostics.unresolvedIncomingNames.push(segment.player);
				if (segment.secondary && !outgoing) substitutionDiagnostics.unresolvedOutgoingNames.push(segment.secondary);
				if (incoming?.playerId === row.playerId) substitutionRows.push({ index, period: event.quarterNum, clock: formatClock(event), direction: 'in', text: event.textualFormat });
				if (outgoing?.playerId === row.playerId) substitutionRows.push({ index, period: event.quarterNum, clock: formatClock(event), direction: 'out', text: event.textualFormat });
			}
		}
		return {
			...row,
			captureAvailable: true,
			playerSourceRowAvailable: true,
			providerAlias: alias,
			providerGameStart: player.gameStart,
			providerBoxUpTimeSeconds: Number.isFinite(Number(boxPlayer?.upTime)) ? Number(boxPlayer.upTime) : null,
			providerMinutesFromUpTime: Number.isFinite(Number(boxPlayer?.upTime)) ? Number((Number(boxPlayer.upTime) / 60).toFixed(2)) : null,
			boxCaptureAvailable: Boolean(boxCapture),
			substitutionDiagnostics,
			substitutionRows,
		};
	});
	return { auditVersion: 'cba-transition-cases-v1', season, cases };
}

function formatClock(event) {
	const minutes = Number(event.minutes), seconds = Number(event.seconds);
	return Number.isFinite(minutes) && Number.isFinite(seconds)
		? `${minutes}:${String(seconds).padStart(2, '0')}` : null;
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const repositoryRoot = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(repositoryRoot, 'data/SQL/CBA.sqlite'));
	const season = process.argv[3] || '2026';
	const rawDirectory = path.resolve(process.argv[4] || path.join(repositoryRoot, `data/raw/cba/pbp/${season}`));
	const rawBoxDirectory = path.resolve(process.argv[5] || path.join(repositoryRoot, `data/raw/cba/${season}/payloads`));
	const limit = Number(process.argv[6]) || 20;
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		console.log(JSON.stringify({ database: databasePath, rawDirectory, rawBoxDirectory, ...auditCbaTransitionCases(db, season, rawDirectory, rawBoxDirectory, limit) }, null, 2));
	} finally { db.close(); }
}
