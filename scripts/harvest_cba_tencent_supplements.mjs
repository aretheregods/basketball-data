#!/usr/bin/env node
// Harvests the CBA period-break substitutions from Tencent's live text into per-game
// supplement files. The official CBA feed deletes exactly one row per period break; Tencent
// keeps it. Every name is mapped to the official box roster by exact normalized name, and a
// name that is missing or ambiguous is dropped rather than guessed. The transformer still
// validates every declared substitution against the box score's `upTime`/`plusMinus`.
//
// Pipeline step: run `node run.js --league=cba --years=2026 --step=supplements`, or this
// script directly. `--dry-run` plans with no network and no writes; `--smoke` performs one
// live game as a real network smoke test and fails when nothing is written.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
	cbaPlayerIdentityNameKey,
} from '../src/scrapers/cba/providers/CbaSupplementProvider.mjs';
import {
	extractTencentBreakSubstitutions,
	fetchTencentCbaText,
} from '../src/scrapers/cba/providers/TencentCbaTextProvider.mjs';
import { transformCbaPbp } from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';

/**
 * @description Harvests one season's break substitutions from Tencent live text.
 * @param {Object} [options] - Harvest options
 * @param {string} [options.season='2026'] - Catalog season start year
 * @param {number} [options.limit=Infinity] - Maximum games to process
 * @param {boolean} [options.force=false] - Overwrite existing supplement files
 * @param {boolean} [options.dryRun=false] - Plan only: no network, no writes
 * @param {boolean} [options.smoke=false] - One live game as a network smoke test
 * @param {string} [options.databasePath='data/SQL/CBA.sqlite'] - Read-only CBA catalog
 * @returns {Promise<Record<string, any>>} Harvest report
 */
export async function harvestCbaTencentSupplements(options = {}) {
	const season = String(options.season ?? '2026');
	const dryRun = Boolean(options.dryRun);
	const smoke = Boolean(options.smoke);
	const limit = smoke ? 1 : (Number.isFinite(options.limit) ? Number(options.limit) : Number.POSITIVE_INFINITY);
	const force = smoke ? true : Boolean(options.force);
	const databasePath = path.resolve(options.databasePath ?? 'data/SQL/CBA.sqlite');
	const root = `data/raw/cba/${season}/supplements`;

	const database = new DatabaseSync(databasePath, { readOnly: true });
	let games;
	let rosterByGame = new Map();
	try {
		games = database.prepare(`
			SELECT id, home_team_id, away_team_id FROM games
			WHERE season_id = ? AND game_state = 'final' ORDER BY game_date
		`).all(season);
		for (const row of database.prepare(`
			SELECT game_id, player_id, player_name, team_id, start_position, up_time, plus_minus
			FROM player_game_stats
		`).all()) {
			const key = String(row.game_id);
			rosterByGame.set(key, [...(rosterByGame.get(key) || []), {
				playerId: String(row.player_id),
				playerName: String(row.player_name || ''),
				teamId: String(row.team_id),
				startPosition: String(row.start_position || '').trim(),
				upTime: Number(row.up_time),
				plusMinus: Number(row.plus_minus),
			}]);
		}
	} finally {
		database.close();
	}

	const report = {
		season,
		dryRun,
		smoke,
		planned: games.length,
		processed: 0,
		written: 0,
		skippedExisting: 0,
		noBreakRows: 0,
		unresolvedNames: 0,
		rejected: [],
		rows: 0,
		failures: [],
	};

	if (dryRun) {
		report.plan = games.slice(0, 10).map((game) => String(game.id));
		return report;
	}

	const rawByGame = new Map();
	for (const game of games) {
		try {
			const rawPath = path.resolve(`data/raw/cba/pbp/${season}`, `${game.id}.json`);
			rawByGame.set(String(game.id), JSON.parse(await fs.readFile(rawPath, 'utf8')));
		} catch {
			// A game without a stored raw payload cannot be validated here.
		}
	}

	let processed = 0;
	for (const game of games) {
		if (processed >= limit) break;
		processed += 1;
		const gameId = String(game.id);
		const scheduleId = gameId.split('_')[1];
		const filePath = path.resolve(root, `${scheduleId}.json`);
		if (!force) {
			try {
				await fs.access(filePath);
				report.skippedExisting += 1;
				continue;
			} catch {
				// absent: harvest it
			}
		}
		const roster = rosterByGame.get(gameId) || [];
		try {
			const events = await fetchTencentCbaText(scheduleId);
			const breaks = extractTencentBreakSubstitutions(events);
			report.processed += 1;
			if (breaks.length === 0) {
				report.noBreakRows += 1;
				continue;
			}
			const byName = new Map();
			for (const player of roster) {
				const key = cbaPlayerIdentityNameKey(player.playerName);
				if (!key) continue;
				byName.set(key, [...(byName.get(key) || []), player]);
			}
			const substitutions = [];
			const players = [];
			for (const row of breaks) {
				const inRows = byName.get(cbaPlayerIdentityNameKey(row.inName)) || [];
				const outRows = byName.get(cbaPlayerIdentityNameKey(row.outName)) || [];
				if (inRows.length !== 1 || outRows.length !== 1) {
					report.unresolvedNames += 1;
					continue;
				}
				const [inPlayer] = inRows;
				const [outPlayer] = outRows;
				if (inPlayer.teamId !== outPlayer.teamId) {
					report.unresolvedNames += 1;
					continue;
				}
				substitutions.push({ period: row.period, inId: inPlayer.playerId, outId: outPlayer.playerId });
				if (!players.some((player) => player.providerId === inPlayer.playerId)) {
					players.push({ providerId: inPlayer.playerId, name: inPlayer.playerName, teamId: inPlayer.teamId });
				}
				if (!players.some((player) => player.providerId === outPlayer.playerId)) {
					players.push({ providerId: outPlayer.playerId, name: outPlayer.playerName, teamId: outPlayer.teamId });
				}
			}
			if (substitutions.length === 0) continue;
			// A break substitution is only evidence if it does not *lower* this game's
			// five-player coverage. Two of the harvested games would fall below the
			// exposure bar, so they are rejected here instead of shipped.
			const fiveShare = (withSupplement) => {
				const raw = rawByGame.get(gameId);
				if (!raw) return null;
				const home = roster.filter((player) => player.teamId === String(game.home_team_id));
				const away = roster.filter((player) => player.teamId === String(game.away_team_id));
				const context = {
					home: home.filter((player) => player.startPosition).map((player) => player.playerId),
					away: away.filter((player) => player.startPosition).map((player) => player.playerId),
					rosterByTeam: {
						[game.home_team_id]: home.map((player) => player.playerId),
						[game.away_team_id]: away.map((player) => player.playerId),
					},
					rosterBySide: { home: home.map((player) => player.playerId), away: away.map((player) => player.playerId) },
					statsByPlayer: new Map(roster.map((player) => [player.playerId, { upTime: player.upTime, plusMinus: player.plusMinus }])),
				};
				if (withSupplement) {
					const byPeriod = new Map();
					for (const row of substitutions) byPeriod.set(row.period, [...(byPeriod.get(row.period) || []), [row.inId, row.outId]]);
					context.periodSubstitutions = byPeriod;
				}
				const stints = transformCbaPbp(gameId, raw, `CBA${season}`, context).stints;
				const seconds = stints.reduce((total, stint) => total + Number(stint.duration_seconds || 0), 0);
				const five = stints.filter((stint) =>
					JSON.parse(stint.home_lineup_hash).length === 5 && JSON.parse(stint.away_lineup_hash).length === 5,
				).reduce((total, stint) => total + Number(stint.duration_seconds || 0), 0);
				return { share: seconds > 0 ? five / seconds : 0, seconds };
			};
			const before = fiveShare(false);
			const after = fiveShare(true);
			if (before && after && after.share < before.share - 1e-9) {
				report.rejected.push({ game: gameId, before: Number(before.share.toFixed(4)), after: Number(after.share.toFixed(4)) });
				continue;
			}
			const capture = events
				.filter((event) => String(event.quarterTime || '') === '10:00' || String(event.quarterTime || '') === '12:00')
				.map((event) => `${event.quarter}|${event.quarterTime}|${event.content}`)
				.join('\n');
			await fs.mkdir(path.dirname(filePath), { recursive: true });
			await fs.writeFile(filePath, JSON.stringify({
				gameId,
				source: 'tencent',
				sourceCaptureSha256: crypto.createHash('sha256').update(capture).digest('hex'),
				players,
				substitutions,
			}, null, 2), 'utf8');
			report.written += 1;
			report.rows += substitutions.length;
			if (report.written % 10 === 0) {
				console.error(JSON.stringify({ written: report.written, rows: report.rows }));
			}
			// The feed is public but rate-limited; be polite between games.
			await new Promise((resolve) => setTimeout(resolve, 120));
		} catch (error) {
			report.failures.push({ game: gameId, error: error instanceof Error ? error.message : String(error) });
			if (report.failures.length > 5 && !smoke) break;
			if (smoke) throw error;
		}
	}
	return report;
}

const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (scriptPath && import.meta.url === pathToFileURL(scriptPath).href) {
	const args = process.argv.slice(2);
	const season = args.find((arg) => /^\d{4}$/.test(arg)) ?? '2026';
	const limitIndex = args.indexOf('--limit');
	const smoke = args.includes('--smoke');
	const report = await harvestCbaTencentSupplements({
		season,
		limit: limitIndex > -1 ? Number(args[limitIndex + 1]) : undefined,
		force: args.includes('--force') || smoke,
		dryRun: args.includes('--dry-run'),
		smoke,
	});
	console.log(JSON.stringify({
		season: report.season,
		dryRun: report.dryRun,
		smoke: report.smoke,
		planned: report.planned,
		plan: report.plan,
		processed: report.processed,
		written: report.written,
		skippedExisting: report.skippedExisting,
		noBreakRows: report.noBreakRows,
		unresolvedNames: report.unresolvedNames,
		rejected: report.rejected.length,
		rows: report.rows,
		failures: report.failures.length,
	}, null, 2));
	if (smoke && report.written === 0) {
		console.error('❌ Live smoke test wrote no supplement file.');
		process.exit(1);
	}
}
