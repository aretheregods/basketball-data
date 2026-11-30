import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildGamePlayerCrosswalk, playerIdentityNameKey, summarizePlayerCrosswalk } from '../src/analysis/provider-player-crosswalk.mjs';

const root = path.resolve(import.meta.dirname, '..');
const league = String(process.argv[2] || '').toLowerCase();
const season = String(process.argv[3] || '2026');
const outputPath = process.argv[4] ? path.resolve(process.argv[4]) : null;
if (!['euroleague', 'eurocup'].includes(league)) throw new Error('Usage: node scripts/build_europe_player_crosswalk.mjs <euroleague|eurocup> [season] [output.json]');

const databasePath = path.join(root, `data/SQL/${league.toUpperCase()}.sqlite`);
const rawDir = path.join(root, `data/raw/europe/${season}`);
const db = new DatabaseSync(databasePath, { readOnly: true });
const gameRows = db.prepare('SELECT id, season_id, home_team_id, away_team_id FROM games WHERE competition_id = ? AND season_id = ?').all(league, season);
const result = [];
const missingCaptures = [];
const normalizeTeam = playerIdentityNameKey;
try {
	for (const game of gameRows) {
		const capturePath = path.join(rawDir, `${game.id}.json`);
		let rawText;
		try { rawText = await readFile(capturePath, 'utf8'); }
		catch { missingCaptures.push(game.id); continue; }
		const capture = JSON.parse(rawText);
		const captureSha256 = createHash('sha256').update(rawText).digest('hex');
		const canonicalRows = db.prepare('SELECT player_id, player_name, team_id FROM player_game_stats WHERE game_id = ?').all(game.id);
		const teamRows = db.prepare('SELECT team_id, team_name FROM team_game_stats WHERE game_id = ?').all(game.id);
		for (const rawTeam of [capture.homeTeam, capture.awayTeam]) {
			const teamRow = teamRows.find((row) => normalizeTeam(row.team_name) === normalizeTeam(rawTeam?.teamName));
			if (!teamRow) {
				result.push({ league_id: league, game_id: game.id, season_id: String(game.season_id), team_id: null,
					mapping_method: 'same_game_team_normalized_name_exact', mapping_status: 'team_unmatched', source_capture_sha256: captureSha256,
					provider_team_name: rawTeam?.teamName || null });
				continue;
			}
			const gameTeamRows = canonicalRows.filter((row) => String(row.team_id) === String(teamRow.team_id));
			const providerRows = (rawTeam?.players || []).map((row) => ({
				providerPlayerId: String(row.playerId || '').trim(), playerName: String(row.playerName || ''), captureSha256,
			})).filter((row) => row.providerPlayerId);
			result.push(...buildGamePlayerCrosswalk({
				leagueId: league, providerNamespace: `${league}-official`, gameId: String(game.id),
				seasonId: String(game.season_id), teamId: String(teamRow.team_id),
				canonicalRows: gameTeamRows.map((row) => ({ playerId: String(row.player_id), playerName: String(row.player_name) })),
				providerRows,
			}));
		}
	}
} finally { db.close(); }

const report = { schema_version: 1, league, season, generated_at: new Date().toISOString(), source: { database: path.relative(root, databasePath), raw_directory: path.relative(root, rawDir) },
	missing_capture_game_ids: missingCaptures, summary: summarizePlayerCrosswalk(result), mappings: result };
const serialized = `${JSON.stringify(report, null, 2)}\n`;
if (outputPath) await writeFile(outputPath, serialized);
else process.stdout.write(serialized);
console.error(`${league} ${season}: ${report.summary.verified} verified; ${report.summary.unmatched} unmatched; ${report.summary.ambiguous} ambiguous; ${missingCaptures.length} games missing captures${outputPath ? `; wrote ${outputPath}` : ''}`);
