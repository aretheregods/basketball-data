#!/usr/bin/env node
/**
 * Decides which leagues without a live feed need an intraday refresh right now.
 *
 * The daily 05:17 UTC publish is the only refresh these leagues get. Their games are
 * played after it — B.League and CBA tip in the Asian afternoon, and a late NBA game
 * finishes around 06:00 UTC — so until the next morning the served slate says `scheduled`
 * for games that already have a final score. This gate is the cheap first step of the
 * intraday workflow: it reads each league's published dates and slates (edge-cached
 * answers, a handful of requests) and names the leagues whose newest slates still carry a
 * game that is live, near tip-off, or past its tip-off without a result.
 *
 * A league whose games are all final is skipped, so a quiet league costs no refresh and
 * no D1 writes. A source read that fails is an error, never a silent skip: a gate that
 * cannot see the catalog cannot claim there is nothing to do. One unreadable league marks
 * itself due and does not stop the gate from finding the other leagues that are due.
 *
 * Usage:
 *   node scripts/intraday_leagues.mjs [--leagues=WNBA,BLEAGUE,CBA,NBL]
 *     [--base=https://sports-data-web-staging.likelyhigh.workers.dev] [--now=ISO]
 *     [--lead-minutes=90] [--github-env]
 */

import fs from 'node:fs';

/**
 * Every product league, in registry order.
 *
 * The gate, not this list, decides what runs: a league is selected only when one of its
 * newest slates carries a game that is live, near tip-off, or past tip-off without a
 * result. A league with a Worker-side live route (NBA, BNXT, EuroLeague) is still included,
 * because that route serves today only — a game that finished after the last publish is
 * archived by this pipeline, and yesterday's slate must settle for every league alike.
 *
 * The publish is scores-only (schedule and game rows), which is what a slate is read from
 * and all a two-hourly cadence can afford.
 */
export const INTRADAY_LEAGUES = Object.freeze([
	'NBA', 'WNBA', 'EUROLEAGUE', 'EUROCUP', 'BNXT', 'KORISLIIGA', 'BLEAGUE', 'CBA', 'NBL',
]);

/** How close to tip-off a scheduled game makes its league due. */
export const LEAD_MINUTES = 90;

/** States that already mean a game's result is known (or will never arrive). */
const TERMINAL_STATES = new Set(['final', 'forfeit', 'postponed', 'cancelled', 'complete', 'completed']);

const USER_AGENT = 'sports-data-intraday/1.0 (+https://github.com/sports-data/probability-engine)';

/**
 * @description Reads a `--name=value` argument, accepting `--name value` too.
 * @param {string} name - Argument name without dashes.
 * @returns {string | undefined} Argument value.
 */
function arg(name) {
	const prefix = `--${name}=`;
	const argv = process.argv.slice(2);
	const index = argv.findIndex((value) => value === `--${name}` || value.startsWith(prefix));
	if (index === -1) return undefined;
	return argv[index].startsWith(prefix) ? argv[index].slice(prefix.length) : argv[index + 1];
}

/**
 * @description Whether one game asks for a refresh.
 * @param {Record<string, any>} game - A published `ScheduledGame` row.
 * @param {{now: Date, today: string, leadMinutes: number}} options
 * @returns {boolean}
 */
export function gameNeedsRefresh(game, { now, today, leadMinutes = LEAD_MINUTES }) {
	const state = String(game?.gameState ?? game?.liveGameState?.state ?? '').toLowerCase();
	if (TERMINAL_STATES.has(state) || state === 'post') return false;
	if (state === 'live' || state === 'in') return true;
	if (state !== 'scheduled' && state !== 'pre') return false;
	const date = String(game?.date ?? '').slice(0, 10);
	// A game dated before today that is still scheduled is missing its result; that is
	// exactly the staleness this workflow exists to close, so it is due regardless of clock.
	if (date && date < today) return true;
	const start = Date.parse(String(game?.scheduledStart ?? ''));
	if (Number.isFinite(start)) return start <= now.getTime() + leadMinutes * 60_000;
	// No clock: a game listed for today may have started, so it cannot be skipped safely.
	return date === today;
}

/**
 * @description Selects the leagues whose slates still have a game to refresh.
 * @param {Array<{code: string, games: Array<Record<string, any>>, readError?: string}>} leagues
 * @param {{now?: Date, leadMinutes?: number}} [options]
 * @returns {Array<{code: string, games: number, reasons: string[], dates: string[], readError?: string}>} The due
 *   leagues, with the dates of the games that ask for the refresh.
 */
export function selectDueLeagues(leagues, { now = new Date(), leadMinutes = LEAD_MINUTES } = {}) {
	const today = now.toISOString().slice(0, 10);
	const due = [];
	for (const league of leagues) {
		if (league.readError) {
			due.push({
				code: league.code,
				games: 0,
				reasons: [`catalog read failed: ${league.readError}`],
				dates: [],
				readError: league.readError,
			});
			continue;
		}
		const games = Array.isArray(league.games) ? league.games : [];
		const reasons = [];
		/** @type {string[]} */
		const dates = [];
		for (const game of games) {
			if (!gameNeedsRefresh(game, { now, today, leadMinutes })) continue;
			const state = String(game?.gameState ?? 'unknown');
			const start = game?.scheduledStart ?? 'no start time';
			reasons.push(`${game?.gameId ?? 'game'} ${state} ${start}`);
			const date = String(game?.date ?? '').slice(0, 10);
			if (/^\d{4}-\d{2}-\d{2}$/.test(date)) dates.push(date);
		}
		if (reasons.length) due.push({ code: league.code, games: games.length, reasons, dates });
	}
	return due;
}

/**
 * @description Reads one league's newest dates and their slates from the published API.
 * @param {{base: string, code: string, now: Date}} options
 * @returns {Promise<Array<Record<string, any>>>} The games on the newest slates.
 */
export async function readPublishedSlates({ base, code, now }) {
	const request = async (path) => {
		const response = await fetch(`${base}${path}`, {
			headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
			signal: AbortSignal.timeout(20_000),
		});
		if (!response.ok) throw new Error(`${code} ${path} answered ${response.status}`);
		return response.json();
	};
	const datesBody = await request(`/v1/leagues/${encodeURIComponent(code)}/dates`);
	const dates = (Array.isArray(datesBody?.data) ? datesBody.data : []).filter((date) => typeof date === 'string');
	// Yesterday and tomorrow are read too: a UTC boundary puts an Asian evening game on
	// the next UTC date, and a game that just ended can still sit on yesterday's slate.
	const day = (offset) => new Date(now.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
	const window = new Set([day(-1), day(0), day(1)]);
	const selected = dates.filter((date) => window.has(date)).sort();
	const games = [];
	for (const date of selected) {
		const slate = await request(`/v1/leagues/${encodeURIComponent(code)}/games?date=${date}`);
		if (Array.isArray(slate?.data)) games.push(...slate.data);
	}
	return games;
}

/**
 * @description Reads one league's freshness: where its published catalog stops.
 *
 * One aggregate row, so it is cheaper than a slate read. A failed read returns null and
 * never skips a league: an unreadable answer must cost a refresh, not hide one.
 * @param {{base: string, code: string}} options
 * @returns {Promise<{newestGameDate: string|null, newestFinalDate: string|null, games: number, finals: number}|null>} Freshness.
 */
export async function readFreshness({ base, code }) {
	try {
		const response = await fetch(`${base}/v1/leagues/${encodeURIComponent(code)}/freshness`, {
			headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
			signal: AbortSignal.timeout(20_000),
		});
		if (!response.ok) return null;
		const body = await response.json();
		const data = body?.data;
		if (!data || typeof data !== 'object') return null;
		return {
			newestGameDate: typeof data.newestGameDate === 'string' ? data.newestGameDate : null,
			newestFinalDate: typeof data.newestFinalDate === 'string' ? data.newestFinalDate : null,
			games: Number(data.games ?? 0),
			finals: Number(data.finals ?? 0),
		};
	} catch {
		return null;
	}
}

/**
 * @description Says why a league needs no publish, when its whole catalog is settled.
 *
 * A slate entry can stay `live`, or past its tip-off with no result, while the catalog has
 * already recorded every game as settled. Publishing again cannot change that, so the gate
 * skips it. A league with a game on today's date or later never takes this path: a fixture
 * still to be played is work for a later run.
 * @param {{newestGameDate: string|null, games: number, finals: number}|null} freshness - Freshness read.
 * @param {Date} now - Current time.
 * @returns {string|undefined} A human-readable reason, or undefined when the league may be due.
 */
export function settledReason(freshness, now = new Date()) {
	if (!freshness || freshness.games <= 0) return undefined;
	if (freshness.finals < freshness.games) return undefined;
	if (!freshness.newestGameDate || !freshness.newestFinalDate) return undefined;
	const today = now.toISOString().slice(0, 10);
	if (freshness.newestGameDate >= today) return undefined;
	return `every one of its ${freshness.games} game(s) is settled and none is dated ${today} or later`;
}

/**
 * @description Runs the gate and prints the result.
 * @returns {Promise<Array<{code: string, games: number, reasons: string[]}>>}
 */
export async function main() {
	const base = (arg('base') ?? process.env.INTRADAY_API_BASE ?? 'https://sports-data-web-staging.likelyhigh.workers.dev').replace(/\/$/, '');
	const only = (arg('leagues') ?? INTRADAY_LEAGUES.join(','))
		.split(',')
		.map((code) => code.trim().toUpperCase())
		.filter(Boolean);
	const now = arg('now') ? new Date(String(arg('now'))) : new Date();
	if (Number.isNaN(now.getTime())) throw new Error('--now must be a parseable timestamp');
	const leadMinutes = Number(arg('lead-minutes') ?? LEAD_MINUTES);
	if (!Number.isFinite(leadMinutes) || leadMinutes < 0) throw new Error('--lead-minutes must be a non-negative number');

	const leagues = [];
	let readable = 0;
	for (const code of only) {
		try {
			const games = await readPublishedSlates({ base, code, now });
			leagues.push({
				code,
				games,
				freshness: await readFreshness({ base, code }),
			});
			readable += 1;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// Never let one league's failed read hide the leagues that are due. The unreadable
			// league is marked due too, because its catalog could not show it was settled.
			leagues.push({ code, games: [], freshness: null, readError: message });
		}
	}
	if (only.length > 0 && readable === 0) {
		throw new Error(`No league catalog could be read from ${base}: ${leagues.map((league) => `${league.code}: ${league.readError}`).join('; ')}`);
	}
	// The slate decides which games look unfinished; the freshness read decides whether the
	// catalog already holds every result, which a stale `live` row on a slate cannot change.
	const selected = selectDueLeagues(leagues, { now, leadMinutes });
	const skipped = new Map();
	const due = selected.filter((entry) => {
		if (entry.readError) return true;
		const reason = settledReason(leagues.find((league) => league.code === entry.code)?.freshness, now);
		if (reason) skipped.set(entry.code, reason);
		return !reason;
	});

	console.log(`Intraday gate at ${now.toISOString()} (lead ${leadMinutes} min, ${base})`);
	for (const league of leagues) {
		const entry = due.find((candidate) => candidate.code === league.code);
		const settled = skipped.get(league.code);
		const read = Array.isArray(league.games) ? league.games.length : league.games;
		console.log(entry?.readError
			? `  DUE   ${league.code.padEnd(9)} catalog read failed: ${entry.readError}`
			: entry
				? `  DUE   ${league.code.padEnd(9)} ${entry.reasons.length}/${read} game(s): ${entry.reasons.join('; ')}`
				: settled
					? `  fresh ${league.code.padEnd(9)} ${read} game(s), catalog settled: ${settled}`
					: `  fresh ${league.code.padEnd(9)} ${read} game(s), nothing to refresh`);
	}

	const codes = due.map((entry) => entry.code);
	const summary = [
		`### Intraday refresh: ${codes.length ? codes.join(', ') : 'none due'}`,
		'',
		// The window is not chosen here: each league starts at its own newest settled date,
		// read from the published catalog, so the gate only has to name the leagues.
		...(codes.length
			? due.map((entry) => entry.readError
				? `- **${entry.code}**: catalog read failed (${entry.readError}); refreshing without a catalog baseline`
				: `- **${entry.code}**: ${entry.reasons.length} unresolved/upcoming game(s)`)
			: ['- Every selected league has only final games on its newest slates.']),
		'',
	].join('\n');
	if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
	if (process.argv.includes('--github-env')) {
		if (!process.env.GITHUB_ENV) throw new Error('--github-env needs GITHUB_ENV to be set');
		fs.appendFileSync(process.env.GITHUB_ENV, `INTRADAY_ONLY=${codes.join(',')}\n`);
	}
	return due;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('intraday_leagues.mjs')) {
	main().catch((error) => {
		console.error(`Intraday gate failed: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
