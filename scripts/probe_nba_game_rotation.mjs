#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultGames = [
	path.resolve(here, '../data/raw/nba/2025/0022500002.json'),
	path.resolve(here, '../data/raw/nba/2025/0022500013.json'),
	path.resolve(here, '../data/raw/nba/2025/0022500200.json'),
];
const args = process.argv.slice(2);
const timeoutArg = args.find((arg) => arg.startsWith('--timeout='));
const databaseArg = args.find((arg) => arg.startsWith('--database='));
const summaryOnly = args.includes('--summary');
const offlineOnly = args.includes('--offline');
const captureDirArg = args.find((arg) => arg.startsWith('--capture-dir='));
const manifestArg = args.find((arg) => arg.startsWith('--manifest='));
const reportArg = args.find((arg) => arg.startsWith('--report='));
const captureDirectory = path.resolve(captureDirArg?.slice('--capture-dir='.length) || path.resolve(here, '../data/raw/nba/gamerotation'));
const timeoutMs = Number(timeoutArg?.slice('--timeout='.length) || 8000);
const databasePath = path.resolve(databaseArg?.slice('--database='.length) || path.resolve(here, '../data/SQL/NBA.sqlite'));
let gamePaths = args.filter((arg) => !arg.startsWith('--')).map((file) => path.resolve(file));
if (manifestArg) {
	const manifestPath = path.resolve(manifestArg.slice('--manifest='.length));
	const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
	if (!Array.isArray(manifest.gameIds) || manifest.gameIds.some((gameId) => !/^\d{10}$/.test(String(gameId)))) {
		throw new TypeError(`Invalid NBA game ID list in ${manifestPath}`);
	}
	gamePaths = manifest.gameIds.map((gameId) => path.resolve(here, `../data/raw/nba/${2000 + Number(String(gameId).slice(3, 5))}/${gameId}.json`));
}
if (gamePaths.length === 0) gamePaths.push(...defaultGames);
if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
	throw new RangeError('timeout must be an integer between 1 and 30000 ms');
}


function boxMinutes(value) {
	const match = String(value ?? '').match(/^(\d+):(\d{1,2})$/);
	return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

async function latestRotationCapture(season, gameId) {
	const directory = path.join(captureDirectory, season, gameId);
	const files = (await fs.readdir(directory)).filter((file) => /\.(json|txt)$/.test(file)).sort();
	const file = files.at(-1);
	if (!file) throw new Error(`No immutable GameRotation capture found for ${gameId}`);
	const capturePath = path.join(directory, file);
	const text = await fs.readFile(capturePath, 'utf8');
	const status = Number(file.match(/-status-(\d+)\./)?.[1] || 200);
	return { text, capturePath, capturedAt: (await fs.stat(capturePath)).mtime.toISOString(), status,
		contentType: file.endsWith('.json') ? 'application/json' : 'text/plain',
		contentSha256: createHash('sha256').update(text).digest('hex') };
}

async function inspectGame(gamePath) {
	const game = JSON.parse(await fs.readFile(gamePath, 'utf8'));
	const gameId = String(game.gameId || '');
	if (!/^\d{10}$/.test(gameId)) throw new Error(`Invalid NBA game ID in ${gamePath}`);
	const seasonStartYear = 2000 + Number(gameId.slice(3, 5));
	const season = `${seasonStartYear}-${String(seasonStartYear + 1).slice(-2)}`;
	const seasonType = gameId.startsWith('001') ? 'Pre Season' : gameId.startsWith('004') ? 'Playoffs' : 'Regular Season';
	const url = new URL('https://stats.nba.com/stats/gamerotation');
	url.search = new URLSearchParams({ GameID: gameId, LeagueID: '00', Season: season, SeasonType: seasonType }).toString();
	const startedAt = new Date().toISOString();
	try {
	let text, capturePath, capturedAt, contentSha256, status, contentType;
		let captureError = null;
		if (offlineOnly) {
			({ text, capturePath, capturedAt, contentSha256, status, contentType } = await latestRotationCapture(season, gameId));
		} else {
			const response = await fetch(url, {
				headers: {
					'User-Agent': 'Mozilla/5.0 (compatible; sports-data-source-audit/1.0)',
					'Referer': 'https://www.nba.com/',
					'Origin': 'https://www.nba.com',
					'Accept': 'application/json, text/plain, */*',
				},
				signal: AbortSignal.timeout(timeoutMs),
			});
			status = response.status;
			contentType = response.headers.get('content-type');
			text = await response.text();
			capturedAt = new Date().toISOString();
			const captureName = capturedAt.replace(/[:.]/g, '-');
			const captureExtension = (contentType || '').includes('json') ? '.json' : '.txt';
			capturePath = path.join(captureDirectory, season, gameId, `${captureName}-status-${status}${captureExtension}`);
			try {
				await fs.mkdir(path.dirname(capturePath), { recursive: true });
				await fs.writeFile(capturePath, text, { flag: 'wx' });
				contentSha256 = createHash('sha256').update(text).digest('hex');
			} catch (error) {
				captureError = error instanceof Error ? error.message : String(error);
			}
		}
	let payload;
	try { payload = JSON.parse(text); } catch { payload = null; }
	const sets = Array.isArray(payload?.resultSets) ? payload.resultSets : [];
	const rotations = sets.filter((set) => Array.isArray(set?.headers) && Array.isArray(set?.rowSet));
	const players = [];
	for (const set of rotations) {
		const headers = set.headers;
		const index = Object.fromEntries(headers.map((header, position) => [header, position]));
		for (const row of set.rowSet) players.push({
			teamSet: set.name,
			id: String(row[index.PERSON_ID]),
			name: `${row[index.PLAYER_FIRST]} ${row[index.PLAYER_LAST]}`,
			teamId: String(row[index.TEAM_ID]),
			in: Number(row[index.IN_TIME_REAL]),
			out: Number(row[index.OUT_TIME_REAL]),
			points: Number(row[index.PLAYER_PTS]),
		});
	}
	const boxes = [...(game.homeTeam?.players || []), ...(game.awayTeam?.players || [])];
	const intervalsById = new Map();
	for (const rotation of players) {
		const rows = intervalsById.get(rotation.id) || [];
		rows.push(rotation);
		intervalsById.set(rotation.id, rows);
	}
	const minuteComparisons = boxes.map((box) => {
		const expectedSeconds = boxMinutes(box.statistics?.minutes);
		const intervals = intervalsById.get(String(box.personId)) || [];
		const rotationSeconds = intervals.reduce((total, row) => total + Math.max(0, row.out - row.in) / 10, 0);
		return { playerId: String(box.personId), name: box.name, boxSeconds: expectedSeconds,
			rotationSeconds: Number(rotationSeconds.toFixed(1)), differenceSeconds: expectedSeconds === null ? null : Number((rotationSeconds - expectedSeconds).toFixed(1)),
			intervalCount: intervals.length };
	});
	const comparable = minuteComparisons.filter((row) => row.differenceSeconds !== null);
	const absErrors = comparable.map((row) => Math.abs(row.differenceSeconds)).sort((a, b) => a - b);
	const pointsById = new Map();
	for (const rotation of players) pointsById.set(rotation.id, (pointsById.get(rotation.id) || 0) + rotation.points);
	const pointDifferences = boxes.map((box) => ({ playerId: String(box.personId), name: box.name,
		boxPoints: Number(box.statistics?.points || 0), rotationPoints: pointsById.get(String(box.personId)) || 0 }))
		.filter((row) => row.boxPoints !== row.rotationPoints);
	const db = new DatabaseSync(databasePath, { readOnly: true });
	let events;
	let databaseGame;
	try {
		databaseGame = db.prepare('SELECT home_score,away_score,home_team_id,away_team_id FROM games WHERE id=?').get(gameId);
		events = db.prepare(`SELECT event_id,period,seconds_remaining,player_id,team_id,event_type,home_score,away_score
			FROM game_play_by_play WHERE game_id=? ORDER BY period,game_seconds_remaining DESC,event_id`).all(gameId);
	} finally { db.close(); }
	const byPlayer = new Map();
	for (const rotation of players) byPlayer.set(rotation.id, [...(byPlayer.get(rotation.id) || []), rotation]);
	let pbpRosterActors = 0;
	let pbpActorsOutsideRotation = 0;
	const pbpContradictions = [];
	for (const event of events) {
		// Fouls, violations, substitutions, timeouts and period markers can be attributed
		// to bench/admin actors; only player actions that imply court presence are checked.
		if (![1, 2, 3, 4, 5, 10].includes(Number(event.event_type))) continue;
		const playerId = String(event.player_id ?? '');
		const intervals = byPlayer.get(playerId) || [];
		if (!intervals.length || !playerId || playerId === '0') continue;
		const period = Number(event.period);
		const secondsRemaining = Number(event.seconds_remaining);
		const periodLength = period <= 4 ? 720 : 300;
		const elapsed = (period <= 4 ? (period - 1) * 720 : 4 * 720 + (period - 5) * 300)
			+ periodLength - secondsRemaining;
		const teamIntervals = intervals.filter((row) => row.teamId === String(event.team_id));
		const active = teamIntervals.some((row) => row.in / 10 <= elapsed + 1 && row.out / 10 >= elapsed - 1);
		pbpRosterActors++;
		if (!active) {
			pbpActorsOutsideRotation++;
			if (pbpContradictions.length < 20) pbpContradictions.push({ eventId: event.event_id, period, secondsRemaining, elapsedGameSeconds: elapsed, playerId, actor: boxes.find((box) => String(box.personId) === playerId)?.name || null, teamId: String(event.team_id), eventType: event.event_type, rotationIntervals: teamIntervals.map(({ in: start, out }) => ({ in: start / 10, out: out / 10 })) });
		}
	}
	const report = {
		requestedAt: startedAt,
		capturedAt,
		capturePath,
		contentSha256,
		captureError,
		gameId,
		season,
		seasonType,
		localFile: gamePath,
		url: url.toString(),
		status,
		contentType,
		validJson: payload !== null,
		resultSets: sets.map((set) => ({
			name: set.name,
			rowCount: set.rowSet?.length ?? null,
			playerIds: Array.isArray(set.rowSet) ? [...new Set(set.rowSet.map((row) => row[4]))].length : 0,
			invalidIntervals: Array.isArray(set.rowSet) ? set.rowSet.filter((row) => !Number.isFinite(Number(row[7])) || !Number.isFinite(Number(row[8])) || Number(row[8]) < Number(row[7])).length : null,
		})),
		rotationRows: players.length,
		boxPlayers: boxes.length,
		boxPlayerIdsMatched: comparable.length,
		rotationPlayersMissingFromBox: [...intervalsById.keys()].filter((id) => !boxes.some((box) => String(box.personId) === id)),
		minuteReconciliation: {
			meanAbsoluteDifferenceSeconds: absErrors.length ? Number((absErrors.reduce((sum, value) => sum + value, 0) / absErrors.length).toFixed(2)) : null,
			absoluteDifferenceTotalSeconds: absErrors.reduce((sum, value) => sum + value, 0),
			comparedPlayers: comparable.length,
			medianAbsoluteDifferenceSeconds: absErrors.length ? absErrors[Math.floor(absErrors.length / 2)] : null,
			playersOver60Seconds: comparable.filter((row) => Math.abs(row.differenceSeconds) > 60).length,
			playersMissingIntervals: minuteComparisons.filter((row) => row.boxSeconds > 0 && row.intervalCount === 0).length,
			largestDifferences: [...comparable].sort((a, b) => Math.abs(b.differenceSeconds) - Math.abs(a.differenceSeconds)).slice(0, 5),
		},
		rotationPointsReconciliation: { boxPlayers: boxes.length, mismatchedPlayers: pointDifferences.length, examples: pointDifferences.slice(0, 10) },
		pbpReconciliation: { databasePath, gameFound: Boolean(databaseGame), catalogScore: databaseGame ? [databaseGame.home_score, databaseGame.away_score] : null,
			rawBoxScore: [game.homeTeam?.score ?? null, game.awayTeam?.score ?? null], terminalPbpScore: events.length ? [events.at(-1).home_score, events.at(-1).away_score] : null,
			eventRows: events.length, rosterActorEvents: pbpRosterActors, actorsOutsideRotationAtEventTime: pbpActorsOutsideRotation,
			contradictionExamples: pbpContradictions },
		bodyPrefix: payload === null ? text.slice(0, 300) : undefined,
	};
	if (status < 200 || status >= 300 || rotations.length === 0 || players.length === 0) report.error = 'missing rotation result sets or player rows';
	return report;
	} catch (error) {
		return { requestedAt: startedAt, gameId, localFile: gamePath, url: url.toString(), error: String(error) };
	}
}

const reports = [];
for (const gamePath of gamePaths) reports.push(await inspectGame(gamePath));
let output;
if (summaryOnly) {
	const successful = reports.filter((report) => report.status === 200 && !report.error);
	const comparisons = successful.reduce((sum, report) => sum + report.minuteReconciliation.comparedPlayers, 0);
	const absoluteSeconds = successful.reduce((sum, report) => sum + report.minuteReconciliation.absoluteDifferenceTotalSeconds, 0);
	const scoreMatched = (report) => {
		const raw = report.pbpReconciliation?.rawBoxScore;
		const terminal = report.pbpReconciliation?.terminalPbpScore;
		return Array.isArray(raw) && Array.isArray(terminal) && raw[0] !== null && raw[1] !== null
			&& raw[0] === terminal[0] && raw[1] === terminal[1];
	};
	output = { generatedAt: new Date().toISOString(), timeoutMs, summary: {
		requestedGames: reports.length, successfulGames: successful.length,
		gamesWithPbp: successful.filter((report) => report.pbpReconciliation?.eventRows > 0).length,
		gamesWithExactScoreMatch: successful.filter(scoreMatched).length,
		rotationPlayerComparisons: successful.reduce((sum, report) => sum + report.minuteReconciliation.comparedPlayers, 0),
		rotationMinuteMaeSeconds: comparisons ? Number((absoluteSeconds / comparisons).toFixed(2)) : null,
		playersOver60Seconds: successful.reduce((sum, report) => sum + report.minuteReconciliation.playersOver60Seconds, 0),
		pointMismatches: successful.reduce((sum, report) => sum + report.rotationPointsReconciliation.mismatchedPlayers, 0),
		rosteredOnCourtPbpActors: successful.reduce((sum, report) => sum + report.pbpReconciliation.rosterActorEvents, 0),
		actorsOutsideRotationIntervals: successful.reduce((sum, report) => sum + report.pbpReconciliation.actorsOutsideRotationAtEventTime, 0),
		games: reports.map((report) => ({ gameId: report.gameId, season: report.season || null, status: report.status || null,
			contentSha256: report.contentSha256 || null,
			rotationRows: report.rotationRows || 0, playersCompared: report.minuteReconciliation?.comparedPlayers || 0,
			minuteMaeSeconds: report.minuteReconciliation?.meanAbsoluteDifferenceSeconds ?? null,
			pointMismatches: report.rotationPointsReconciliation?.mismatchedPlayers ?? null,
			rosteredOnCourtPbpActors: report.pbpReconciliation?.rosterActorEvents ?? null,
			actorsOutsideRotationIntervals: report.pbpReconciliation?.actorsOutsideRotationAtEventTime ?? null,
			pbpEvents: report.pbpReconciliation?.eventRows ?? null,
			scoreMatched: scoreMatched(report),
			error: report.error || null }))
	} };
} else {
	output = { generatedAt: new Date().toISOString(), timeoutMs, reports };
}
const serializedOutput = JSON.stringify(output, null, 2);
console.log(serializedOutput);
if (reportArg) {
	const reportPath = path.resolve(reportArg.slice('--report='.length));
	await fs.mkdir(path.dirname(reportPath), { recursive: true });
	await fs.writeFile(reportPath, serializedOutput, { flag: 'wx' });
}
if (reports.some((report) => report.error)) process.exitCode = 2;
