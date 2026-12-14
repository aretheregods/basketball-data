#!/usr/bin/env node
/**
 * Reads what each league has already published, so a refresh fetches only what is missing.
 *
 * A runner has no idea what the databases already hold, so it re-downloads the season. This
 * asks the published API for each league's season schedule — one request per league, the
 * same rows a slate is read from — and writes the game ids, dates and states to one file.
 * The refresh then skips every game the catalog already calls final.
 *
 * Usage:
 *   node scripts/published_context.mjs [--out=data/context/published.json]
 *     [--base=https://sports-data-web-staging.likelyhigh.workers.dev] [--leagues=NBA,WNBA]
 *
 * A league whose schedule cannot be read is recorded with its error and left out of the
 * skip list. A failed read is never treated as "nothing published", because that would
 * repeat the fetch it was meant to avoid, silently and at full cost.
 */
import fs from 'node:fs';
import path from 'node:path';

const USER_AGENT = 'sports-data-published-context/1.0 (+https://github.com/sports-data/probability-engine)';

/**
 * @description Reads a `--name=value` argument.
 * @param {string} name - Argument name without dashes.
 * @returns {string|undefined} Argument value.
 */
function arg(name) {
	const prefix = `--${name}=`;
	return process.argv.slice(2).find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

const root = path.resolve(import.meta.dirname, '..');
const base = (arg('base') ?? process.env.INTRADAY_API_BASE ?? 'https://sports-data-web-staging.likelyhigh.workers.dev').replace(/\/$/, '');
const outPath = path.resolve(root, arg('out') ?? 'data/context/published.json');
const { SEASONS } = await import('../src/utils/seasons.mjs');
const only = (arg('leagues') ?? Object.keys(SEASONS).join(','))
	.split(',')
	.map((code) => code.trim().toUpperCase())
	.filter(Boolean);

/**
 * @description Reads one league's published season schedule.
 * @param {string} code - League code.
 * @param {string} season - Season label the catalog stores.
 * @returns {Promise<{season: string, games: Array<Record<string, any>>}>} Published rows.
 */
async function readSeason(code, season) {
	const request = async (label) => {
		const url = `${base}/v1/leagues/${encodeURIComponent(code)}/schedule?season=${encodeURIComponent(label)}`;
		const response = await fetch(url, {
			headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) throw new Error(`${code} schedule answered ${response.status}`);
		const body = await response.json();
		if (!Array.isArray(body?.data)) throw new Error(`${code} schedule returned no data array`);
		return body.data;
	};
	let games = await request(season);
	// A league may store its season with the code in the label (the WNBA writes `WNBA2026`).
	// An empty answer is retried once with that spelling instead of reporting a quiet league.
	if (games.length === 0) {
		const labelled = `${code}${season}`;
		const retry = await request(labelled);
		if (retry.length > 0) return { season: labelled, games: retry };
	}
	return { season, games };
}

const context = { generatedAt: new Date().toISOString(), base, leagues: {} };
let failures = 0;
for (const code of only) {
	const season = SEASONS[code];
	if (!season) {
		context.leagues[code] = { error: `no season is registered for ${code}` };
		failures += 1;
		continue;
	}
	try {
		const { games } = await readSeason(code, season);
		const compact = games
			.map((game) => ({
				gameId: String(game?.gameId ?? ''),
				date: String(game?.date ?? '').slice(0, 10),
				gameState: String(game?.gameState ?? ''),
				scheduledStart: game?.scheduledStart ?? null,
			}))
			.filter((game) => game.gameId);
		const settled = compact.filter((game) => ['final', 'forfeit'].includes(game.gameState.toLowerCase()));
		const final = settled.length;
		// Where the database reaches: the newest date it holds at all, and the newest date it
		// holds a settled result for. A refresh window starts from the settled one.
		const newest = (rows) => rows.reduce((latest, game) =>
			(/^\d{4}-\d{2}-\d{2}$/.test(game.date) && (!latest || game.date > latest) ? game.date : latest), null);
		const newestGameDate = newest(compact);
		const newestFinalDate = newest(settled);
		context.leagues[code] = { season, published: compact.length, final, newestGameDate, newestFinalDate, games: compact };
		console.log(`${code.padEnd(11)} ${String(compact.length).padStart(5)} published, ${String(final).padStart(5)} final` +
			`, newest game ${newestGameDate ?? '-'}, newest final ${newestFinalDate ?? '-'}`);
	} catch (error) {
		// A read that fails must not look like a league with nothing published.
		context.leagues[code] = { season, error: error instanceof Error ? error.message : String(error) };
		failures += 1;
		console.error(`${code.padEnd(11)} failed: ${context.leagues[code].error}`);
	}
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(context, null, 2)}\n`, 'utf8');
const readable = Object.values(context.leagues).filter((league) => Array.isArray(league.games)).length;
console.log(`\nWrote ${path.relative(root, outPath)} (${readable} league(s) readable, ${failures} failed).`);
// A league that could not be read only costs a download; the run itself is still safe. No
// readable league at all means the file cannot narrow anything, so that is an error.
process.exitCode = readable === 0 ? 1 : 0;
