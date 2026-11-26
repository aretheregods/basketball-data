import fs from 'node:fs/promises';
import path from 'node:path';
import { transformCBA } from '../src/scrapers/cba/cba_transform.mjs';

const seasonStart = Number(process.argv[2]);
if (!Number.isInteger(seasonStart) || seasonStart < 2015) {
	throw new Error('Usage: node scripts/audit_cba_archive.mjs <season-start-year>');
}

const rawRoot = path.resolve('data/raw/cba');
const boxscoreDir = path.join(rawRoot, String(seasonStart));
const pbpDir = path.join(rawRoot, 'pbp', String(seasonStart));
const scheduleDir = path.join(rawRoot, 'schedule', String(seasonStart));
const scheduleFiles = (await fs.readdir(scheduleDir)).filter((file) => file.startsWith('official_') && file.endsWith('.json')).sort();
if (scheduleFiles.length === 0) throw new Error(`No official CBA schedule snapshots found in ${scheduleDir}`);

/** Newer snapshots take precedence while older snapshots retain non-overlapping fixture coverage. */
const scheduleById = new Map();
for (const file of scheduleFiles) {
	const snapshot = JSON.parse(await fs.readFile(path.join(scheduleDir, file), 'utf8'));
	for (const game of snapshot.games || []) {
		const id = String(game.scheduleId || '').trim();
		if (id) scheduleById.set(id, game);
	}
}
const scheduleGames = [...scheduleById.values()];
const finals = scheduleGames.filter((game) => game.isFinal);

const readFilesById = async (directory, idOf) => {
	const records = new Map();
	for (const file of (await fs.readdir(directory)).filter((name) => name.endsWith('.json'))) {
		const value = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
		const id = String(idOf(value, file) || '').trim();
		if (id) records.set(id, value);
	}
	return records;
};
const boxscores = await readFilesById(boxscoreDir, (value) => String(value.gameId || '').split('_').at(-1));
const pbp = await readFilesById(pbpDir, (value) => value.scheduleId);
const missingBoxscores = [];
const boxScoreMismatches = [];
const missingPbp = [];
const pbpScoreMismatches = [];
const pbpIdentityMismatches = [];

for (const game of finals) {
	const id = String(game.scheduleId);
	const box = boxscores.get(id);
	if (!box) {
		missingBoxscores.push(id);
	} else {
		const homeScore = Number(box.homeTeam?.score);
		const awayScore = Number(box.awayTeam?.score);
		if (homeScore !== Number(game.homeScore) || awayScore !== Number(game.visitingScore)) boxScoreMismatches.push(id);
	}

	const events = pbp.get(id)?.events || [];
	if (events.length === 0) {
		missingPbp.push(id);
		continue;
	}
	const homeScore = Math.max(...events.map((event) => Number(event.homeScore) || 0));
	const awayScore = Math.max(...events.map((event) => Number(event.visitorScore) || 0));
	if (homeScore !== Number(game.homeScore) || awayScore !== Number(game.visitingScore)) pbpScoreMismatches.push(id);
	if (String(pbp.get(id).homeTeamId) !== String(game.homeTeamId) || String(pbp.get(id).awayTeamId) !== String(game.visitingTeamId)) pbpIdentityMismatches.push(id);
}

const transformed = await transformCBA(boxscoreDir, seasonStart, { schedule: scheduleGames });
const result = {
	seasonStart,
	scheduleSnapshots: scheduleFiles.length,
	scheduleGames: scheduleGames.length,
	competitions: Object.fromEntries([...new Set(scheduleGames.map((game) => game.competitionId))].map((competition) => [competition, scheduleGames.filter((game) => game.competitionId === competition).length])),
	finalGames: finals.length,
	boxscoreFiles: boxscores.size,
	pbpFiles: pbp.size,
	transformedGames: transformed.games.length,
	teamStats: transformed.teams.length,
	playerStats: transformed.players.length,
	quarantinedGames: transformed.quarantined_games.length,
	blankTeamStats: transformed.teams.filter((team) => !team.team_id || !team.team_name).length,
	missingBoxscores,
	boxScoreMismatches,
	missingPbp,
	pbpScoreMismatches,
	pbpIdentityMismatches,
};
console.log(JSON.stringify(result, null, 2));

if (missingBoxscores.length || boxScoreMismatches.length || missingPbp.length || pbpScoreMismatches.length || pbpIdentityMismatches.length || transformed.quarantined_games.length || result.blankTeamStats) {
	process.exitCode = 1;
}
