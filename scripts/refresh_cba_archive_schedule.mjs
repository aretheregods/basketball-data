import fs from 'node:fs/promises';
import path from 'node:path';
import { CbaClubCupClient } from '../src/scrapers/cba/CbaClubCupClient.mjs';
import { CbaEncryptedApiClient } from '../src/scrapers/cba/CbaEncryptedApiClient.mjs';
import { CbaHarvester } from '../src/scrapers/cba/harvesters/CbaHarvester.mjs';

const seasonStart = Number(process.argv[2]);
if (!Number.isInteger(seasonStart) || seasonStart < 2015) {
	throw new Error('Usage: node scripts/refresh_cba_archive_schedule.mjs <season-start-year>');
}

const rawDir = path.resolve('data/raw/cba', String(seasonStart));
const archiveFiles = (await fs.readdir(rawDir)).filter((file) => file.endsWith('.json')).sort();
const dates = new Set();
const cupDates = new Set();
const archiveIds = new Set();
for (const file of archiveFiles) {
	const boxscore = JSON.parse(await fs.readFile(path.join(rawDir, file), 'utf8'));
	const scheduleId = String(boxscore.gameId || '').split('_').at(-1);
	if (scheduleId) archiveIds.add(scheduleId);
	if (boxscore.gameDate) dates.add(String(boxscore.gameDate).slice(0, 10));
	if (boxscore.competitionId === 'cba_club_cup') cupDates.add(String(boxscore.gameDate).slice(0, 10));
}

const standardClient = new CbaEncryptedApiClient('https://data-server.cbaleague.com/api');
const cupClient = new CbaClubCupClient();
const harvester = new CbaHarvester();
const byScheduleId = new Map();
const sourceResponses = [];
const fetchDates = async (client, provider, requestedDates) => {
	for (const date of [...requestedDates].filter(Boolean).sort()) {
		const rows = await client.request(`/schedules/day?day=${date}&auto=0`, {}, 1, 1000);
		const games = Array.isArray(rows) ? rows : [];
		sourceResponses.push({ provider, date, rows: games });
		for (const row of games) {
			const game = harvester.parseScheduleGame(row, seasonStart, provider === 'cbaleague-club-cup' ? { sourceCompetition: 'cba_club_cup' } : {});
			if (game && (provider !== 'cbaleague-club-cup' || game.competitionId === 'cba_club_cup')) {
				byScheduleId.set(game.scheduleId, game);
			}
		}
		console.log(`${provider} ${date}: ${games.length} source rows`);
		await new Promise((resolve) => setTimeout(resolve, 1100));
	}
};

await fetchDates(standardClient, 'cbaleague', dates);
await fetchDates(cupClient, 'cbaleague-club-cup', cupDates);

const missingIds = [...archiveIds].filter((scheduleId) => !byScheduleId.has(scheduleId));
if (missingIds.length > 0) {
	throw new Error(`Official schedule response did not cover ${missingIds.length} cached box scores: ${missingIds.join(', ')}`);
}

const filePath = await harvester.saveScheduleSnapshot(
	[...byScheduleId.values()].sort((left, right) => left.gameDate.localeCompare(right.gameDate) || left.scheduleId.localeCompare(right.scheduleId)),
	seasonStart,
	new Date().toISOString(),
	sourceResponses,
);
console.log(JSON.stringify({
	snapshot: path.relative(process.cwd(), filePath),
	archiveGameIds: archiveIds.size,
	officialGames: byScheduleId.size,
	quarantinedIds: missingIds,
	competitions: Object.fromEntries([...new Set([...byScheduleId.values()].map((game) => game.competitionId))]
		.map((competitionId) => [competitionId, [...byScheduleId.values()].filter((game) => game.competitionId === competitionId).length])),
}, null, 2));
