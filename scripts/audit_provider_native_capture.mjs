import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const captureRoot = path.resolve(process.argv[2] || '');
if (!process.argv[2]) throw new Error('Usage: node scripts/audit_provider_native_capture.mjs <capture-directory>');
const manifest = JSON.parse(await readFile(path.join(captureRoot, 'manifest.json'), 'utf8'));
const root = path.resolve(import.meta.dirname, '..');
const databasePaths = {
	bnxt: path.join(root, 'data/SQL/BNXT.sqlite'),
	korisliiga: path.join(root, 'data/SQL/FINNISH_KORSILIIGA.sqlite'),
};
const fields = ['fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'pts', 'plus_minus'];
const reports = [];

function numberOrNull(value) {
	if (value === null || value === undefined || value === '') return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function mappedStats(league, raw) {
	if (league === 'bnxt') {
		const fg2m = numberOrNull(raw.two_point_made);
		const fg2a = numberOrNull(raw.two_point_all);
		const fg3m = numberOrNull(raw.three_point_made);
		const fg3a = numberOrNull(raw.three_point_all);
		return {
			fgm: fg2m === null || fg3m === null ? null : fg2m + fg3m,
			fga: fg2a === null || fg3a === null ? null : fg2a + fg3a,
			fg3m, fg3a,
			ftm: numberOrNull(raw.free_throw_made), fta: numberOrNull(raw.free_throw_all),
			oreb: numberOrNull(raw.offensive_rebound), dreb: numberOrNull(raw.defensive_rebound),
			reb: numberOrNull(raw.total_rebound), ast: numberOrNull(raw.assist),
			stl: numberOrNull(raw.steal), blk: numberOrNull(raw.block),
			tov: numberOrNull(raw.turnover), pf: numberOrNull(raw.foul),
			pts: numberOrNull(raw.points), plus_minus: numberOrNull(raw.plusminus),
		};
	}
	const fg2m = numberOrNull(raw.s_2m);
	const fg2a = numberOrNull(raw.s_2a);
	const fg3m = numberOrNull(raw.s_3m);
	const fg3a = numberOrNull(raw.s_3a);
	return {
		fgm: numberOrNull(raw.fgm) ?? (fg2m === null || fg3m === null ? null : fg2m + fg3m),
		fga: numberOrNull(raw.fga) ?? (fg2a === null || fg3a === null ? null : fg2a + fg3a),
		fg3m, fg3a, ftm: numberOrNull(raw.ftm), fta: numberOrNull(raw.fta),
		oreb: numberOrNull(raw.ro), dreb: numberOrNull(raw.rd), reb: numberOrNull(raw.rt),
		ast: numberOrNull(raw.ass), stl: numberOrNull(raw.st), blk: numberOrNull(raw.bl_fv),
		tov: numberOrNull(raw.turnovers), pf: numberOrNull(raw.pf_cm), pts: numberOrNull(raw.points),
		plus_minus: numberOrNull(raw.plus_minus),
	};
}

function nameKey(value) {
	return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

for (const league of ['bnxt', 'korisliiga']) {
	const db = new DatabaseSync(databasePaths[league], { readOnly: true });
	const gameReports = [];
	const entries = manifest.entries.filter((entry) => entry.league === league && entry.label === 'boxscore' && entry.path);
	for (const entry of entries) {
		const payload = JSON.parse(await readFile(path.join(captureRoot, entry.path), 'utf8'));
		const nativeTeams = league === 'bnxt' ? (payload.data || []) : (payload.teams || []);
		if (nativeTeams.length < 2) {
			gameReports.push({ gameId: entry.gameId, status: 'provider-response-without-two-team-boxscores', nativeTeamCount: nativeTeams.length });
			continue;
		}
		const dbTeams = db.prepare('SELECT * FROM team_game_stats WHERE game_id = ?').all(entry.gameId);
		const dbPlayers = db.prepare('SELECT * FROM player_game_stats WHERE game_id = ?').all(entry.gameId);
		const teamFieldAudit = [];
		const playerFieldAudit = [];
		const mismatchDetails = [];
		let matchedPlayers = 0;
		let unmatchedPlayers = 0;
		let playerMismatches = 0;
		let teamMismatches = 0;
		const totals = league === 'korisliiga'
			? JSON.parse(await readFile(path.join(captureRoot, `${entry.path.replace('.boxscore.json', '.teams.json')}`), 'utf8')).teams || []
			: [];
		for (const nativeTeam of nativeTeams) {
			const teamName = league === 'bnxt' ? nativeTeam.team?.name : (nativeTeam.team_name_en || nativeTeam.team_name_fi);
			const dbTeam = dbTeams.find((row) => nameKey(row.team_name) === nameKey(teamName));
			const nativeTotal = league === 'bnxt'
				? nativeTeam.total || {}
				: totals.find((row) => row.team_public_id === nativeTeam.team_public_id) || {};
			if (!dbTeam) { teamMismatches += 1; mismatchDetails.push({ type: 'team-identity', sourceName: teamName }); }
			const mappedTeam = mappedStats(league, nativeTotal);
			for (const field of fields) {
				const source = mappedTeam[field];
				teamFieldAudit.push({ field, missing: source === null, observedZero: source === 0,
					matchesNormalized: dbTeam && source !== null && dbTeam[field] !== null ? Number(dbTeam[field]) === source : null });
				if (dbTeam && source !== null && dbTeam[field] !== null && Number(dbTeam[field]) !== source) {
					teamMismatches += 1;
					mismatchDetails.push({ type: 'team-stat', team: teamName, field, source, normalized: Number(dbTeam[field]) });
				}
			}
			for (const nativePlayer of (nativeTeam.players || [])) {
				const rawPlayer = league === 'bnxt' ? nativePlayer : nativePlayer;
				const playerObject = league === 'bnxt' ? rawPlayer.player || {} : rawPlayer;
				const playerName = `${playerObject.first_name || ''} ${playerObject.last_name || ''}`.trim();
				const dbPlayer = dbPlayers.find((row) => nameKey(row.player_name) === nameKey(playerName) && (!dbTeam || String(row.team_id) === String(dbTeam.team_id)));
				if (!dbPlayer) { unmatchedPlayers += 1; continue; }
				matchedPlayers += 1;
				const mappedPlayer = mappedStats(league, rawPlayer);
				for (const field of fields) {
					const source = mappedPlayer[field];
					playerFieldAudit.push({ field, missing: source === null, observedZero: source === 0,
						matchesNormalized: source !== null && dbPlayer[field] !== null ? Number(dbPlayer[field]) === source : null });
					if (source !== null && dbPlayer[field] !== null && Number(dbPlayer[field]) !== source) {
						playerMismatches += 1;
						mismatchDetails.push({ type: 'player-stat', player: playerName, field, source, normalized: Number(dbPlayer[field]) });
					}
				}
			}
		}
		const summarize = (observations) => Object.fromEntries(fields.map((field) => {
			const rows = observations.filter((item) => item.field === field);
			return [field, {
				rows: rows.length,
				missing: rows.filter((item) => item.missing).length,
				observedZero: rows.filter((item) => item.observedZero).length,
				mismatches: rows.filter((item) => item.matchesNormalized === false).length,
			}];
		}));
		gameReports.push({ gameId: entry.gameId, status: 'audited', nativeTeams: nativeTeams.length,
			matchedPlayers, unmatchedPlayers, teamMismatches, playerMismatches,
			teamFields: summarize(teamFieldAudit), playerFields: summarize(playerFieldAudit), mismatchDetails });
	}
	db.close();
	reports.push({ league, gameCount: gameReports.length, games: gameReports });
}

console.log(JSON.stringify({ captureId: manifest.captureId, reports }, null, 2));
