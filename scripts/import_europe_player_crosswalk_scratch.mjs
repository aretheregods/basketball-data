import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyVerifiedPlayerCrosswalk } from '../src/analysis/provider-player-crosswalk-sqlite.mjs';

const root = path.resolve(import.meta.dirname, '..');
const reportFile = process.argv[2] ? path.resolve(process.argv[2]) : null;
const targetFile = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (!reportFile || !targetFile) throw new Error('Usage: node scripts/import_europe_player_crosswalk_scratch.mjs <crosswalk-report.json> <scratch.sqlite>');
const canonicalDirectory = path.join(root, 'data/SQL') + path.sep;
if (targetFile.startsWith(canonicalDirectory)) throw new Error('Refusing canonical archive path; use a scratch SQLite file outside data/SQL.');
const report = JSON.parse(await readFile(reportFile, 'utf8'));
if (!['euroleague', 'eurocup'].includes(report.league) || !Array.isArray(report.mappings)) throw new Error('Input must be a EuroLeague/EuroCup crosswalk report.');
const existingPath = await realpath(targetFile).catch(() => null);
if (existingPath && existingPath.startsWith(canonicalDirectory)) throw new Error('Refusing canonical archive path.');
const db = new DatabaseSync(targetFile);
try {
	const hasBoxTable = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='player_game_stats'").get();
	const boxBefore = hasBoxTable ? db.prepare('SELECT COUNT(*) AS rows, COUNT(DISTINCT player_id) AS players FROM player_game_stats').get() : { rows: 0, players: 0 };
	const outcome = applyVerifiedPlayerCrosswalk(db, report.mappings);
	const boxAfter = hasBoxTable ? db.prepare('SELECT COUNT(*) AS rows, COUNT(DISTINCT player_id) AS players FROM player_game_stats').get() : { rows: 0, players: 0 };
	if (boxBefore.rows !== boxAfter.rows || boxBefore.players !== boxAfter.players) throw new Error('Scratch import unexpectedly changed box-score row/player counts.');
	const crosswalkRows = db.prepare('SELECT COUNT(*) AS count FROM provider_player_identity_crosswalk WHERE league_id = ?').get(report.league).count;
	console.log(JSON.stringify({ league: report.league, outcome, crosswalkRows,
		boxRowsBefore: boxBefore.rows, boxRowsAfter: boxAfter.rows,
		boxPlayerIdsBefore: boxBefore.players, boxPlayerIdsAfter: boxAfter.players, targetFile }, null, 2));
} finally { db.close(); }
