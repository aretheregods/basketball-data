#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { classifyCbaText, resolveCbaRosterPlayer, transformCbaPbp } from '../src/scrapers/cba/pbp/CbaPbpTransformer.mjs';
import { parseMinutes } from './audit_player_feature_readiness.mjs';

/**
 * Summarizes exact-5v5 exposure from a stint list and compares it with normalized box minutes.
 * @param {Array<Record<string, unknown>>} stints - Stored or freshly transformed stints.
 * @param {Map<string, {homeTeamId: string, awayTeamId: string}>} games - Game-side lookup.
 * @param {Map<string, {gameId: string, teamId: string, playerId: string, playerName: string, minutes: number}>} players - Box rows.
 * @param {Map<string, number>} [exposure=new Map()] - Mutable player exposure accumulator.
 * @returns {{stints: number, fiveOnFiveStints: number, positiveDurationFiveOnFive: number, rosterResolvedPositiveDurationFiveOnFive: number}}
 */
function accumulateExposure(stints, games, players, exposure = new Map()) {
	let fiveOnFiveStints = 0;
	let positiveDurationFiveOnFive = 0;
	let rosterResolvedPositiveDurationFiveOnFive = 0;
	for (const stint of stints) {
		const duration = Number(stint.duration_seconds);
		if (!Number.isFinite(duration)) continue;
		let home, away;
		try {
			home = JSON.parse(String(stint.home_lineup_hash));
			away = JSON.parse(String(stint.away_lineup_hash));
		} catch { continue; }
		if (!Array.isArray(home) || !Array.isArray(away) || home.length !== 5 || away.length !== 5
			|| new Set(home.map(String)).size !== 5 || new Set(away.map(String)).size !== 5) continue;
		fiveOnFiveStints++;
		if (duration <= 0) continue;
		positiveDurationFiveOnFive++;
		const gameId = String(stint.game_id);
		const game = games.get(gameId);
		if (!game) continue;
		const keys = [
			...home.map((playerId) => `${gameId}:${game.homeTeamId}:${String(playerId)}`),
			...away.map((playerId) => `${gameId}:${game.awayTeamId}:${String(playerId)}`),
		];
		if (!keys.every((key) => players.has(key))) continue;
		rosterResolvedPositiveDurationFiveOnFive++;
		for (const key of keys) exposure.set(key, (exposure.get(key) ?? 0) + duration);
	}
	return { stints: stints.length, fiveOnFiveStints, positiveDurationFiveOnFive, rosterResolvedPositiveDurationFiveOnFive };
}

/**
 * Compares stored CBA stints with a read-only in-memory retransformation from source captures.
 * No database or source capture is modified.
 * @param {DatabaseSync} db - Open CBA SQLite archive.
 * @param {string} season - Catalog season to inspect.
 * @param {string} rawDirectory - Immutable raw PBP capture directory.
 * @returns {Record<string, unknown>} Source roster, substitution, and exposure diagnostics.
 */
export function auditCbaRosterLineupRebuild(db, season, rawDirectory) {
	const gameRows = db.prepare(`SELECT id,home_team_id,away_team_id FROM games WHERE season_id=?
		AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=games.id)`).all(season);
	const games = new Map(gameRows.map((row) => [String(row.id), {
		homeTeamId: String(row.home_team_id), awayTeamId: String(row.away_team_id),
	}]));
	const playerRows = db.prepare(`SELECT game_id,team_id,player_id,player_name,min,start_position FROM player_game_stats
		WHERE season=? AND game_id IN (SELECT id FROM games WHERE season_id=?
		AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=games.id))`).all(season, season);
	const players = new Map(playerRows.map((row) => {
		const gameId = String(row.game_id), teamId = String(row.team_id), playerId = String(row.player_id);
		return [`${gameId}:${teamId}:${playerId}`, {
			gameId, teamId, playerId, playerName: String(row.player_name ?? ''), minutes: parseMinutes(row.min) ?? 0,
		}];
	}));
	// Box-score starters (per-game `gameStart` -> `start_position`) are the only lineup source.
	const starters = new Map();
	for (const row of playerRows) {
		if (!String(row.start_position || '').trim()) continue;
		const key = `${String(row.game_id)}:${String(row.team_id)}`;
		if (!starters.has(key)) starters.set(key, []);
		starters.get(key).push(String(row.player_id));
	}
	const lineupContextFor = (gameId) => {
		const game = games.get(gameId);
		if (!game) return null;
		const home = starters.get(`${gameId}:${game.homeTeamId}`) ?? [];
		const away = starters.get(`${gameId}:${game.awayTeamId}`) ?? [];
		if (home.length !== 5 || away.length !== 5) return null;
		return { home, away };
	};
	const storedStints = db.prepare(`SELECT game_id,home_lineup_hash,away_lineup_hash,duration_seconds
		FROM game_stints WHERE game_id IN (SELECT id FROM games WHERE season_id=?
		AND EXISTS (SELECT 1 FROM game_play_by_play e WHERE e.game_id=games.id))`).all(season);
	const storedExposure = new Map();
	const stored = accumulateExposure(storedStints, games, players, storedExposure);
	const rebuiltExposure = new Map();
	let rebuiltStints = 0;
	let missingCaptures = 0;
	let substitutionTextRows = 0;
	let classifiedSubstitutionRows = 0;
	let exactActorMappings = 0;
	let uniqueSuffixActorMappings = 0;
	const unclassifiedRows = [];
	const unresolvedActors = new Map();
	const rebuiltStintRows = [];

	for (const game of gameRows) {
		const gameId = String(game.id);
		const capturePath = path.join(rawDirectory, `${gameId}.json`);
		if (!fs.existsSync(capturePath)) { missingCaptures++; continue; }
		const capture = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
		const aliasIndex = new Map();
		for (const player of Array.isArray(capture.players) ? capture.players : []) {
			const alias = String(player?.cnAlias ?? '');
			if (!alias) continue;
			const entries = aliasIndex.get(alias) ?? [];
			entries.push({ side: player.side === 'away' ? 'away' : 'home', playerId: String(player.playerId ?? '') || null });
			aliasIndex.set(alias, entries);
		}
		for (let index = 0; index < (Array.isArray(capture.events) ? capture.events.length : 0); index++) {
			const row = capture.events[index];
			const text = String(row?.textualFormat ?? '').trim();
			if (!/换人|换下|换上|换入/.test(text)) continue;
			substitutionTextRows++;
			const knownNames = Array.isArray(row.playerCNNames) ? row.playerCNNames.map(String) : [];
			const segments = classifyCbaText(text, knownNames);
			const substitution = segments.find((segment) => segment.action === 'SUB');
			if (!substitution) {
				unclassifiedRows.push({ gameId, index, text });
				continue;
			}
			classifiedSubstitutionRows++;
			const rowSide = Number(row.type) === 2 ? 'away' : 'home';
			const incoming = resolveCbaRosterPlayer(substitution.player, rowSide, aliasIndex, knownNames.includes(String(substitution.player)));
			const outgoing = resolveCbaRosterPlayer(substitution.secondary, incoming?.side ?? rowSide, aliasIndex, knownNames.includes(String(substitution.secondary)));
			for (const [name, match, direction, preferredSide] of [
				[substitution.player, incoming, 'in', rowSide],
				[substitution.secondary, outgoing, 'out', incoming?.side ?? rowSide],
			]) {
				if (!name) continue;
				if (!match) {
					const key = `${gameId}:${direction}:${name}`;
					if (!unresolvedActors.has(key)) {
						const matchingBoxRows = playerRows.filter((candidate) => String(candidate.game_id) === gameId && String(candidate.player_name) === name).length;
						unresolvedActors.set(key, { gameId, direction, name, matchingNormalizedBoxRows: matchingBoxRows, text });
					}
					continue;
				}
				const isExact = aliasIndex.has(String(name));
				if (isExact) exactActorMappings++;
				else if (preferredSide === match.side) uniqueSuffixActorMappings++;
			}
		}
		const transformed = transformCbaPbp(gameId, capture, null, lineupContextFor(gameId));
		rebuiltStints += transformed.stints.length;
		rebuiltStintRows.push(...transformed.stints);
	}
	const rebuilt = accumulateExposure(rebuiltStintRows, games, players, rebuiltExposure);
	const compareMinutes = (exposure) => {
		let rows = 0, absoluteSeconds = 0, overcovered = 0, undercovered = 0;
		for (const [key, player] of players) {
			if (player.minutes <= 0) continue;
			const difference = (exposure.get(key) ?? 0) - player.minutes * 60;
			rows++;
			absoluteSeconds += Math.abs(difference);
			if (difference > 60) overcovered++;
			if (difference < -60) undercovered++;
		}
		return {
			comparablePlayerGames: rows,
			meanAbsoluteMinutesDifference: rows ? Number((absoluteSeconds / rows / 60).toFixed(2)) : 0,
			overcoveredByMoreThanOneMinute: overcovered,
			undercoveredByMoreThanOneMinute: undercovered,
		};
	};
	return {
		auditVersion: 'cba-roster-lineup-rebuild-v1',
		season,
		games: gameRows.length,
		capturesAvailable: gameRows.length - missingCaptures,
		substitutionTextRows,
		classifiedSubstitutionRows,
		unclassifiedSubstitutionRows: unclassifiedRows,
		exactActorMappings,
		uniqueSuffixActorMappings,
		unresolvedSubstitutionActors: [...unresolvedActors.values()],
		storedStints: { ...stored, ...compareMinutes(storedExposure) },
		inMemoryRebuild: { ...rebuilt, stints: rebuiltStints, ...compareMinutes(rebuiltExposure) },
	};
}

const scriptPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === scriptPath) {
	const repositoryRoot = path.resolve(import.meta.dirname, '..');
	const databasePath = path.resolve(process.argv[2] || path.join(repositoryRoot, 'data/SQL/CBA.sqlite'));
	const season = process.argv[3] || '2026';
	const rawDirectory = path.resolve(process.argv[4] || path.join(repositoryRoot, `data/raw/cba/pbp/${season}`));
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		console.log(JSON.stringify({ database: databasePath, rawDirectory, ...auditCbaRosterLineupRebuild(db, season, rawDirectory) }, null, 2));
	} finally { db.close(); }
}
