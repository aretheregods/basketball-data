import { createHash } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const projectRoot = path.resolve(import.meta.dirname, '..');
const dbRoot = path.join(projectRoot, 'data', 'SQL');
const captureId = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
const captureRoot = path.join(projectRoot, 'data', 'raw', 'provider-native-captures', captureId);
const limit = Number(process.argv.find((arg) => arg.startsWith('--limit='))?.split('=')[1] || 0);
const requestedLeague = process.argv.find((arg) => arg.startsWith('--league='))?.split('=')[1] || 'all';
const bnxtToken = process.env.BNXT_API_TOKEN || 'BWSyE7sgg9QAurh2JX9cpjzjGc652BWLuNUS';
const manifest = {
	captureId,
	capturedAt: new Date().toISOString(),
	purpose: 'Immutable provider-native source capture for null-vs-zero provenance audit; no normalized archive writes.',
	entries: [],
};

await mkdir(path.dirname(captureRoot), { recursive: true });
await mkdir(captureRoot, { recursive: false });

function gamesFor(databaseName, seasonPredicate) {
	const db = new DatabaseSync(path.join(dbRoot, databaseName), { readOnly: true });
	const rows = db.prepare(`SELECT id, season_id, game_date, home_team_id, away_team_id
		FROM games WHERE game_state = 'final' AND home_score IS NOT NULL AND away_score IS NOT NULL
		${seasonPredicate} ORDER BY game_date DESC, id`).all();
	db.close();
	return rows;
}

async function captureResponse({ league, gameId, label, url, headers = {}, relativePath }) {
	const entry = { league, gameId, label, url, capturedAt: new Date().toISOString() };
	try {
		const response = await fetch(url, { headers });
		entry.status = response.status;
		entry.contentType = response.headers.get('content-type');
		if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
		const bytes = Buffer.from(await response.arrayBuffer());
		const destination = path.join(captureRoot, relativePath);
		await mkdir(path.dirname(destination), { recursive: true });
		const handle = await open(destination, 'wx');
		try { await handle.writeFile(bytes); } finally { await handle.close(); }
		entry.path = relativePath;
		entry.bytes = bytes.length;
		entry.sha256 = createHash('sha256').update(bytes).digest('hex');
	} catch (error) {
		entry.error = error instanceof Error ? error.message : String(error);
	}
	manifest.entries.push(entry);
	return entry;
}

async function captureBnxt() {
	const headers = {
		'X-Authorization': bnxtToken,
		'Content-Type': 'application/json',
		'X-Localization': 'en',
		'User-Agent': 'sports-data-spreader-provider-audit/1.0',
	};
	const games = gamesFor('BNXT.sqlite', "AND season_id = '2027'");
	const selected = limit > 0 ? games.slice(0, limit) : games;
	for (const game of selected) {
		const match = String(game.id).match(/^N(\d{4})_(\d+)$/);
		if (!match) {
			manifest.entries.push({ league: 'bnxt', gameId: game.id, error: 'Unrecognized native BNXT game ID' });
			continue;
		}
		const [, year, gameCode] = match;
		const prefix = `bnxt/${year}/${game.id}`;
		await captureResponse({
			league: 'bnxt', gameId: game.id, label: 'schedule', headers,
			url: `https://bnxt.sportpress.info/api/v1/schedule/find/${gameCode}?lang=en`,
			relativePath: `${prefix}.schedule.json`,
		});
		await captureResponse({
			league: 'bnxt', gameId: game.id, label: 'boxscore', headers,
			url: `https://bnxt.sportpress.info/api/v1/boxscore/game/25/${gameCode}?lang=en`,
			relativePath: `${prefix}.boxscore.json`,
		});
	}
}

async function captureKorisliiga() {
	const baseUrl = 'https://basket.fi/wp-json/basket/v1/pena-api/api/v1';
	const competitionId = 'f874dc00-e92f-5090-beb3-e47826cda185';
	const seasonsEntry = await captureResponse({
		league: 'korisliiga', gameId: null, label: 'season-index',
		url: `${baseUrl}/competitions/${competitionId}/seasons`,
		relativePath: 'korisliiga/seasons.json',
	});
	if (!seasonsEntry.path) return;
	const seasonBytes = await (await import('node:fs/promises')).readFile(path.join(captureRoot, seasonsEntry.path));
	const seasonPayload = JSON.parse(seasonBytes.toString('utf8'));
	const season = (seasonPayload.seasons || []).find((item) => String(item.season_start_year || item.season_year) === '2026');
	const seasonPublicId = season?.season_public_id;
	if (!seasonPublicId) {
		manifest.entries.push({ league: 'korisliiga', error: 'No provider season_public_id matched local season 2026' });
		return;
	}
	const games = gamesFor('FINNISH_KORSILIIGA.sqlite', "AND season_id = '2026'");
	const selected = limit > 0 ? games.slice(0, limit) : games;
	for (const game of selected) {
		const match = String(game.id).match(/^F\d{4}_(.+)$/);
		if (!match) {
			manifest.entries.push({ league: 'korisliiga', gameId: game.id, error: 'Unrecognized native Korisliiga game ID' });
			continue;
		}
		const gameCode = match[1];
		const prefix = `korisliiga/2026/${gameCode}`;
		await captureResponse({
			league: 'korisliiga', gameId: game.id, label: 'boxscore',
			url: `${baseUrl}/competitions/${competitionId}/seasons/${seasonPublicId}/games/${gameCode}/boxscore`,
			relativePath: `${prefix}.boxscore.json`,
		});
		await captureResponse({
			league: 'korisliiga', gameId: game.id, label: 'team-boxscore',
			url: `${baseUrl}/competitions/${competitionId}/seasons/${seasonPublicId}/games/${gameCode}/boxscore/teams`,
			relativePath: `${prefix}.teams.json`,
		});
	}
}

if (requestedLeague === 'all' || requestedLeague === 'bnxt') await captureBnxt();
if (requestedLeague === 'all' || requestedLeague === 'korisliiga') await captureKorisliiga();
manifest.completedAt = new Date().toISOString();
await writeFile(path.join(captureRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ captureId, captureRoot, entries: manifest.entries.length,
	successfulResponses: manifest.entries.filter((entry) => entry.path).length,
	failedResponses: manifest.entries.filter((entry) => entry.error).length,
	limit: limit || 'all', league: requestedLeague }, null, 2));
