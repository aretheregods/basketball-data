#!/usr/bin/env node
// Builds the same-game CBA player crosswalk from second-provider supplement files and,
// with `--apply <scratch.sqlite>`, writes the verified rows to a scratch database.
// Only `verified_exact_name` rows reach the crosswalk table; ambiguous and unmatched
// names stay in the report and are never guessed.
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readCbaSupplement, cbaSupplementPath } from '../src/scrapers/cba/providers/CbaSupplementProvider.mjs';
import { buildCbaPlayerCrosswalk } from '../src/scrapers/cba/providers/CbaPlayerCrosswalk.mjs';
import { applyVerifiedPlayerCrosswalk } from '../src/analysis/provider-player-crosswalk-sqlite.mjs';

const season = process.argv[2] || '2026';
const applyIndex = process.argv.indexOf('--apply');
const applyPath = applyIndex > -1 ? process.argv[applyIndex + 1] : null;
const supplementRoot = process.argv[applyIndex > -1 ? 4 : 3] || `data/raw/cba/${season}/supplements`;

const database = new DatabaseSync('data/SQL/CBA.sqlite', { readOnly: true });
const games = database.prepare(`
	SELECT id, home_team_id, away_team_id FROM games WHERE season_id = ? ORDER BY id
`).all(season);
const rosterByGame = new Map();
for (const row of database.prepare('SELECT game_id, player_id, player_name, team_id FROM player_game_stats').all()) {
	const key = String(row.game_id);
	rosterByGame.set(key, [...(rosterByGame.get(key) || []), {
		playerId: String(row.player_id),
		playerName: String(row.player_name || ''),
		teamId: String(row.team_id),
	}]);
}
database.close();

const report = {
	generatedAt: new Date().toISOString(),
	league: 'cba',
	season,
	supplements: 0,
	rows: 0,
	verified: 0,
	unmatched: 0,
	ambiguous: 0,
	games: [],
};
const mappings = [];
for (const game of games) {
	const gameId = String(game.id);
	const supplement = await readCbaSupplement(season, gameId, { root: 'data/raw/cba' });
	if (!supplement) continue;
	const crosswalk = buildCbaPlayerCrosswalk({
		gameId,
		seasonId: String(season),
		homeTeamId: String(game.home_team_id),
		awayTeamId: String(game.away_team_id),
		canonicalRows: rosterByGame.get(gameId) || [],
		supplement,
	});
	report.supplements += 1;
	report.rows += crosswalk.summary.rows;
	report.verified += crosswalk.summary.verified;
	report.unmatched += crosswalk.summary.unmatched;
	report.ambiguous += crosswalk.summary.ambiguous;
	report.games.push({
		game: gameId,
		source: supplement.source,
		path: cbaSupplementPath(season, gameId),
		...crosswalk.summary,
	});
	mappings.push(...crosswalk.rows);
}

const reportPath = path.resolve(`docs/analysis-audits/cba-player-crosswalk-${new Date().toISOString().slice(0, 10)}.json`);
await fs.mkdir(path.dirname(reportPath), { recursive: true });
await fs.writeFile(reportPath, JSON.stringify({ ...report, mappings }, null, 2), 'utf8');

if (applyPath) {
	const scratch = new DatabaseSync(applyPath);
	const outcome = applyVerifiedPlayerCrosswalk(scratch, mappings);
	scratch.close();
	console.log(`Applied ${outcome.applied} verified row(s), ignored ${outcome.ignored} to ${applyPath}.`);
}
console.log(JSON.stringify({
	report: reportPath,
	season,
	supplements: report.supplements,
	rows: report.rows,
	verified: report.verified,
	unmatched: report.unmatched,
	ambiguous: report.ambiguous,
}, null, 2));
