import fs from 'node:fs/promises';
import path from 'node:path';

const season = String(process.argv[2] || '');
if (!/^\d{4}$/.test(season)) throw new Error('Usage: node scripts/audit_wnba_archive.mjs <season-year>');

const rawRoot = path.resolve('data/raw/wnba');
const schedulePath = path.join(rawRoot, `schedule_${season}.json`);
const boxRoot = path.join(rawRoot, season);
const pbpRoot = path.join(rawRoot, 'pbp', season);
const transformedRoot = path.resolve('data/transformed/wnba', season);
const pbpTransformedPath = path.join(path.resolve('data/transformed/wnba/pbp/all', season), 'transformed.json');
const schedulePayload = JSON.parse(await fs.readFile(schedulePath, 'utf8'));
const scheduleGames = Array.isArray(schedulePayload?.leagueSchedule?.gameDates)
	? schedulePayload.leagueSchedule.gameDates.flatMap((date) => date?.games || [])
	: Array.isArray(schedulePayload?.lscd)
		? schedulePayload.lscd.flatMap((month) => month?.mscd?.g || [])
		: [];
const officialById = new Map();
const duplicateScheduleIds = [];
for (const game of scheduleGames) {
	const id = String(game.gameId || game.gid || '').trim();
	if (!id) continue;
	if (officialById.has(id)) duplicateScheduleIds.push(id);
	officialById.set(id, game);
}

async function readJsonFiles(directory, idOf) {
	const records = new Map();
	for (const file of (await fs.readdir(directory)).filter((name) => name.endsWith('.json'))) {
		const value = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
		const id = String(idOf(value, file) || '').trim();
		if (id) records.set(id, value);
	}
	return records;
}

const rawBoxscores = await readJsonFiles(boxRoot, (value) => value.parameters?.GameID || value.gameId);
const rawPbp = await readJsonFiles(pbpRoot, (value) => value.gameId || value.game?.gameId);
const transformed = JSON.parse(await fs.readFile(path.join(transformedRoot, 'transformed.json'), 'utf8'));
const transformedPbp = JSON.parse(await fs.readFile(pbpTransformedPath, 'utf8'));
const transformedGames = new Map((transformed.games || []).map((game) => [String(game.id), game]));
const teamRows = new Map();
for (const row of transformed.teams || []) {
	const list = teamRows.get(String(row.game_id)) || [];
	list.push(row);
	teamRows.set(String(row.game_id), list);
}
const eventsByGame = new Map();
for (const event of transformedPbp.events || []) {
	const id = String(event.game_id);
	const list = eventsByGame.get(id) || [];
	list.push(event);
	eventsByGame.set(id, list);
}

const missingRawBoxscore = [];
const missingRawPbp = [];
const missingTransformedCatalog = [];
const missingBoxscoreStats = [];
const boxscoreScoreMismatches = [];
const missingPbpGameEnd = [];
const pbpScoreMismatches = [];
const identityProblems = [];
const finals = [...officialById.entries()].filter(([, game]) =>
	Number(game.gameStatus ?? game.st) === 3 || /^final/i.test(String(game.gameStatusText ?? game.stt ?? '')),
);
const finalIds = new Set(finals.map(([id]) => id));
for (const [id, official] of officialById) {
	const home = official.homeTeam || official.h || {};
	const away = official.awayTeam || official.v || {};
	const officialHomeId = String(home.teamId ?? home.tid ?? '');
	const officialAwayId = String(away.teamId ?? away.tid ?? '');
	if (!officialHomeId || !officialAwayId) identityProblems.push(id);
	const catalogGame = transformedGames.get(id);
	if (!catalogGame) missingTransformedCatalog.push(id);
	else if (catalogGame.home_team_id !== officialHomeId || catalogGame.away_team_id !== officialAwayId || catalogGame.game_date?.length !== 10) identityProblems.push(id);
	if (!finalIds.has(id)) continue;
	const officialHomeScore = Number(home.score ?? home.s);
	const officialAwayScore = Number(away.score ?? away.s);
	if (!Number.isFinite(officialHomeScore) || !Number.isFinite(officialAwayScore)) identityProblems.push(id);
	if (!rawBoxscores.has(id)) missingRawBoxscore.push(id);
	if (!rawPbp.has(id)) missingRawPbp.push(id);

	const stats = teamRows.get(id) || [];
	if (stats.length !== 2) missingBoxscoreStats.push(id);
	else {
		const homeStat = stats.find((row) => String(row.team_id) === officialHomeId);
		const awayStat = stats.find((row) => String(row.team_id) === officialAwayId);
		if (!homeStat || !awayStat) identityProblems.push(id);
		else if (Number(homeStat.pts) !== officialHomeScore || Number(awayStat.pts) !== officialAwayScore) boxscoreScoreMismatches.push(id);
	}

	const events = eventsByGame.get(id) || [];
	const gameEnd = events.findLast((event) => event.description === 'Game End');
	if (!gameEnd) missingPbpGameEnd.push(id);
	else if (Number(gameEnd.home_score) !== officialHomeScore || Number(gameEnd.away_score) !== officialAwayScore) pbpScoreMismatches.push(id);
}

const result = {
	season,
	scheduleGames: officialById.size,
	finalGames: finals.length,
	duplicateScheduleIds,
	rawBoxscoreFiles: rawBoxscores.size,
	rawPbpFiles: rawPbp.size,
	transformedCatalogGames: transformedGames.size,
	transformedTeams: (transformed.teams || []).length,
	transformedPlayers: (transformed.players || []).length,
	completeBoxscoreGames: finals.length - missingBoxscoreStats.length,
	missingBoxscoreStats,
	boxscoreScoreMismatches,
	transformedPbpEvents: (transformedPbp.events || []).length,
	transformedPbpStints: (transformedPbp.stints || []).length,
	gamesWithVerifiedPbpGameEnd: finals.length - missingPbpGameEnd.length,
	missingPbpGameEnd,
	pbpScoreMismatches,
	missingRawBoxscore,
	missingRawPbp,
	missingTransformedCatalog,
	identityProblems: [...new Set(identityProblems)],
};
console.log(JSON.stringify(result, null, 2));

if (duplicateScheduleIds.length || boxscoreScoreMismatches.length || pbpScoreMismatches.length ||
	missingRawBoxscore.length || missingRawPbp.length || missingTransformedCatalog.length || result.identityProblems.length) {
	process.exitCode = 1;
}
