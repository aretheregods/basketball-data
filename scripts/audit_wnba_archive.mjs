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
const statLineage = {
	playerRowsChecked: 0, teamRowsChecked: 0, missingTransformedPlayers: 0,
	playerValueMismatches: {}, teamValueMismatches: {}, missingSource: {}, missingBecameValue: {},
};
const statFields = [
	['fgm', 'FGM'], ['fga', 'FGA'], ['fg3m', 'FG3M'], ['fg3a', 'FG3A'], ['ftm', 'FTM'], ['fta', 'FTA'],
	['oreb', 'OREB'], ['dreb', 'DREB'], ['reb', 'REB'], ['ast', 'AST'], ['stl', 'STL'], ['blk', 'BLK'],
	['tov', 'TO'], ['pf', 'PF'], ['pts', 'PTS'], ['plus_minus', 'PLUS_MINUS'],
];
const increment = (record, key) => { record[key] = (record[key] || 0) + 1; };
const compareStatFields = (source, target, mismatchRecord, entity) => {
	for (const [field, sourceField] of statFields) {
		const rawValue = source?.[sourceField];
		const expected = rawValue === null || rawValue === undefined || rawValue === '' || !Number.isFinite(Number(rawValue)) ? null : Number(rawValue);
		const observedValue = target?.[field];
		const observed = observedValue === null || observedValue === undefined || observedValue === '' || !Number.isFinite(Number(observedValue)) ? null : Number(observedValue);
		if (expected === null) {
			increment(statLineage.missingSource, `${entity}.${field}`);
			if (observed !== null) increment(statLineage.missingBecameValue, `${entity}.${field}`);
		} else if (observed === null || Math.abs(expected - observed) > 1e-8) increment(mismatchRecord, field);
	}
};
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
	const raw = rawBoxscores.get(id);
	const resultSets = Array.isArray(raw?.resultSets) ? raw.resultSets : [];
	const toObjects = (set) => {
		if (!Array.isArray(set?.headers) || !Array.isArray(set?.rowSet)) return [];
		return set.rowSet.map((values) => Object.fromEntries(set.headers.map((header, index) => [header, values[index]])));
	};
	const sourcePlayers = toObjects(resultSets.find((set) => set.name === 'PlayerStats'));
	const sourceTeams = toObjects(resultSets.find((set) => set.name === 'TeamStats'));
	const transformedPlayers = new Map((transformed.players || []).filter((row) => String(row.game_id) === id).map((row) => [String(row.player_id), row]));
	for (const source of sourcePlayers) {
		const target = transformedPlayers.get(String(source.PLAYER_ID));
		if (!target) { statLineage.missingTransformedPlayers++; continue; }
		statLineage.playerRowsChecked++;
		compareStatFields(source, target, statLineage.playerValueMismatches, 'player');
	}
	for (const source of sourceTeams) {
		const target = stats.find((row) => String(row.team_id) === String(source.TEAM_ID));
		if (!target) continue;
		statLineage.teamRowsChecked++;
		compareStatFields(source, target, statLineage.teamValueMismatches, 'team');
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
	statLineage,
};
console.log(JSON.stringify(result, null, 2));

if (duplicateScheduleIds.length || boxscoreScoreMismatches.length || pbpScoreMismatches.length ||
	missingRawBoxscore.length || missingRawPbp.length || missingTransformedCatalog.length || result.identityProblems.length ||
	statLineage.missingTransformedPlayers || Object.keys(statLineage.playerValueMismatches).length ||
	Object.keys(statLineage.teamValueMismatches).length || Object.keys(statLineage.missingBecameValue).length) {
	process.exitCode = 1;
}
