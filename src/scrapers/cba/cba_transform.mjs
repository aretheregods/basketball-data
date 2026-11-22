import fs from 'fs/promises';
import path from 'path';
import { BaseNormalizer } from '#utils';

/**
 * @description Canonical CBA team slug mapping, keyed by upper-cased team name
 * (Chinese sponsor/franchise names; Chinese text is case-neutral so upper-casing is a no-op).
 * Loaded from `config/cba_team_mappings.json`.
 * @typedef {Record<string, string>} CbaTeamMappings
 */

/**
 * @description Flat database-ready arrays produced from raw CBA box scores.
 * @typedef {Object} CbaTransformResult
 * @property {Record<string, any>[]} players - Flat `player_game_stats` rows (incl. Team/Bench reconciliation rows)
 * @property {Record<string, any>[]} teams - Flat `team_game_stats` rows
 * @property {Record<string, any>[]} competitions - Competition catalog rows
 * @property {Record<string, any>[]} catalog_teams - Canonical team catalog rows
 * @property {Record<string, any>[]} team_aliases - Team name aliases
 * @property {Record<string, any>[]} catalog_players - Canonical player catalog rows
 * @property {Record<string, any>[]} games - Game catalog rows
 */

/**
 * @description Loads the CBA canonical team slug mappings from
 * `config/cba_team_mappings.json`, keyed by upper-cased team name.
 * @returns {Promise<CbaTeamMappings>} Mapping of upper-cased team names to canonical slugs
 * @throws {Error} If the mapping file cannot be read or parsed
 */
export async function loadCBAMappings() {
	const mappingPath = path.resolve('config/cba_team_mappings.json');
	const mappingContent = await fs.readFile(mappingPath, 'utf8');
	const parsed = JSON.parse(mappingContent);
	/** @type {CbaTeamMappings} */
	const mappings = {};
	for (const [key, value] of Object.entries(parsed)) {
		mappings[key.toUpperCase().trim()] = value;
	}
	return mappings;
}

/**
 * @description Resolves a raw CBA team name to its canonical slug using the configured
 * mappings, falling back to a CJK-preserving slugifier for unknown teams (the generic
 * ASCII-only slugifier used by other leagues would erase Chinese names entirely).
 * @param {string} rawName - Raw team name from the payload (e.g. `广东东阳光`)
 * @param {CbaTeamMappings} mappings - Upper-cased team name to slug mapping
 * @returns {string} Canonical team slug (e.g. `guangdong-tigers`)
 */
function resolveCBATeam(rawName, mappings) {
	const clean = BaseNormalizer.cleanString(rawName);
	const upper = clean.toUpperCase();
	if (mappings[upper]) {
		return mappings[upper];
	}
	return clean.toLowerCase()
		.replace(/[^\p{L}\p{N}\s-]/gu, '')
		.trim()
		.replace(/\s+/g, '-');
}

/**
 * @description Transforms raw CBA box score JSON payloads (unified shape produced by
 * `CbaScraper.request`) into clean, database-ready flat rows.
 *
 * Team totals stay authoritative: whenever the official team score differs from the sum of
 * player points, the variance is emitted as a `Team/Bench` reconciliation row so box scores
 * remain internally consistent without mutating official statistics.
 *
 * @param {string} rawDir - Directory containing the raw unified box score JSON files
 * @param {string|number} year - The season start year (e.g. `2024`)
 * @returns {Promise<CbaTransformResult>} Mapped collection containing player and team rows
 * @throws {Error} If reading or transforming a raw file fails
 */
export async function transformCBA(rawDir, year) {
	let files = [];
	try {
		files = await fs.readdir(rawDir);
	} catch (error) {
		console.warn(`⚠️ Raw CBA directory does not exist: ${rawDir}`);
		return { players: [], teams: [], competitions: [], catalog_teams: [], team_aliases: [], catalog_players: [], games: [] };
	}

	// Side-cache subdirectories (e.g. `payloads/`) never end in `.json`, so the flat
	// scan below only ever picks up unified game files.
	const jsonFiles = files.filter(f => f.endsWith('.json'));
	console.log(`📂 Found ${jsonFiles.length} raw JSON files to transform.`);

	/** @type {CbaTeamMappings} */
	let mappings = {};
	try {
		mappings = await loadCBAMappings();
	} catch (error) {
		console.warn('⚠️ Could not load CBA team mappings:', error.message);
	}

	/** @type {Record<string, any>[]} */
	const allPlayers = [];
	/** @type {Record<string, any>[]} */
	const allTeams = [];
	const competitions = [
		{ id: 'cba', name: 'Chinese Basketball Association', type: 'league' },
		{ id: 'cba_club_cup', name: 'CBA Club Cup', type: 'special_event' }
	];
	const catalogTeams = new Map();
	const teamAliases = new Map();
	const catalogPlayers = new Map();
	const games = [];
	const teamNamesByRawId = new Map();
	try {
		const statsDbPath = path.resolve('data/SQL/CBA.sqlite');
		const { DatabaseSync } = await import('node:sqlite');
		const statsDb = new DatabaseSync(statsDbPath, { readOnly: true });
		try {
			const hasStatsTable = statsDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_game_stats'").get();
			if (hasStatsTable) for (const row of statsDb.prepare("SELECT team_id, team_name, team_abbreviation FROM team_game_stats WHERE league = 'cba' AND team_id != '' GROUP BY team_id, team_name, team_abbreviation").all()) {
				teamNamesByRawId.set(String(row.team_abbreviation), { id: String(row.team_id), name: String(row.team_name) });
			}
		} finally {
			statsDb.close();
		}
	} catch (error) {
		// Existing stats are an optional source for names missing from some archived CBA payloads.
	}
	const pbpDir = path.resolve(path.dirname(rawDir), 'pbp', String(year));
	let pbpTeamIds = new Map();
	try {
		for (const pbpFile of await fs.readdir(pbpDir)) {
			if (!pbpFile.endsWith('.json')) continue;
			const pbp = JSON.parse(await fs.readFile(path.join(pbpDir, pbpFile), 'utf8'));
			if (pbp?.scheduleId) pbpTeamIds.set(String(pbp.scheduleId), pbp);
		}
	} catch (error) {
		// PBP is optional; box-score payload metadata remains the primary source.
	}

	for (const fileName of jsonFiles) {
		const filePath = path.join(rawDir, fileName);
		try {
			const content = await fs.readFile(filePath, 'utf8');
			const rawData = JSON.parse(content);

			if (!rawData) {
				continue;
			}

			if (BaseNormalizer.isGameUnplayed(rawData, 'cba')) {
				console.log(`⏭️ [Transform] Skipping unplayed/future game: ${fileName}`);
				continue;
			}

			const gameId = String(rawData.gameId || '').trim();
			if (!gameId) continue;

			const homeScore = Number(rawData.homeTeam?.score ?? 0);
			const awayScore = Number(rawData.awayTeam?.score ?? 0);
			const pbpMetadata = pbpTeamIds.get(gameId.split('_').pop());
			const homeRawId = String(rawData.homeTeam?.teamId || pbpMetadata?.homeTeamId || '');
			const awayRawId = String(rawData.awayTeam?.teamId || pbpMetadata?.awayTeamId || '');
			const homeTeamId = rawData.homeTeam?.teamName ? resolveCBATeam(rawData.homeTeam.teamName, mappings) : '';
			const awayTeamId = rawData.awayTeam?.teamName ? resolveCBATeam(rawData.awayTeam.teamName, mappings) : '';
			const mappedSlugByName = new Map(Object.entries(mappings).map(([name, id]) => [name, id]));
			const cachedHome = teamNamesByRawId.get(homeRawId);
			const cachedAway = teamNamesByRawId.get(awayRawId);
			const mappedHomeId = homeTeamId || cachedHome?.id || mappedSlugByName.get(pbpMetadata?.homeTeamName || '') || '';
			const mappedAwayId = awayTeamId || cachedAway?.id || mappedSlugByName.get(pbpMetadata?.awayTeamName || '') || '';
			for (const [teamId, rawId, teamObj, cachedTeam] of [[mappedHomeId, homeRawId, rawData.homeTeam, cachedHome], [mappedAwayId, awayRawId, rawData.awayTeam, cachedAway]]) {
				if (!teamId) continue;
				const mappedName = teamObj?.teamName || cachedTeam?.name || teamId;
				const canonicalName = BaseNormalizer.cleanString(mappedName);
				catalogTeams.set(teamId, { id: teamId, canonical_name: canonicalName, country_code: 'CN', primary_domestic_league_id: 'cba' });
				teamAliases.set(canonicalName.toUpperCase(), { alias: canonicalName, team_id: teamId });
				if (teamObj?.teamName) teamAliases.set(String(teamObj.teamName).trim().toUpperCase(), { alias: String(teamObj.teamName).trim(), team_id: teamId });
				if (rawId) teamAliases.set(rawId.toUpperCase(), { alias: rawId, team_id: teamId });
				for (const player of teamObj?.players || []) {
					if (!player.playerId || !player.playerName) continue;
					catalogPlayers.set(String(player.playerId), { id: String(player.playerId), canonical_name: BaseNormalizer.cleanString(player.playerName), normalized_name: BaseNormalizer.normalizeName(player.playerName) });
				}
			}
			if (mappedHomeId && mappedAwayId && rawData.gameDate) games.push({
				id: gameId, competition_id: rawData.competitionId === 'cba_club_cup' ? 'cba_club_cup' : 'cba', season_id: String(rawData.season || year), game_date: String(rawData.gameDate).slice(0, 10),
				home_team_id: mappedHomeId, away_team_id: mappedAwayId,
				home_score: Number.isFinite(homeScore) ? homeScore : null, away_score: Number.isFinite(awayScore) ? awayScore : null,
				event_type: rawData.isSpecialEvent ? 'special_event' : 'league_game',
				event_name: rawData.isSpecialEvent ? (rawData.eventName || 'CBA Club Cup') : null,
				is_special_event: rawData.isSpecialEvent ? 1 : 0
			});

			const processCbaTeam = (teamObj, otherScore) => {
				if (!teamObj) return;
				const rawTeamName = teamObj.teamName || '';
				const canonicalTeamId = resolveCBATeam(rawTeamName, mappings);

				const players = teamObj.players || [];
				let fgm = 0, fga = 0, fg3m = 0, fg3a = 0, ftm = 0, fta = 0;
				let oreb = 0, dreb = 0, reb = 0, ast = 0, stl = 0, blk = 0, tov = 0, pf = 0;
				const pts = teamObj.score || 0;

				for (const p of players) {
					const pStats = p.statistics || {};
					fgm += Number(pStats.fgm ?? 0);
					fga += Number(pStats.fga ?? 0);
					fg3m += Number(pStats.fg3m ?? 0);
					fg3a += Number(pStats.fg3a ?? 0);
					ftm += Number(pStats.ftm ?? 0);
					fta += Number(pStats.fta ?? 0);
					oreb += Number(pStats.oreb ?? 0);
					dreb += Number(pStats.dreb ?? 0);
					reb += Number(pStats.reb ?? 0);
					ast += Number(pStats.ast ?? 0);
					stl += Number(pStats.stl ?? 0);
					blk += Number(pStats.blk ?? 0);
					tov += Number(pStats.tov ?? 0);
					pf += Number(pStats.pf ?? 0);
				}

				allTeams.push({
					game_id: gameId,
					team_id: canonicalTeamId,
					team_name: BaseNormalizer.cleanString(rawTeamName),
					team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
					team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
					min: '200:00',
					fgm,
					fga,
					fg_pct: fga > 0 ? Number((fgm / fga).toFixed(3)) : 0.0,
					fg3m,
					fg3a,
					fg3_pct: fg3a > 0 ? Number((fg3m / fg3a).toFixed(3)) : 0.0,
					ftm,
					fta,
					ft_pct: fta > 0 ? Number((ftm / fta).toFixed(3)) : 0.0,
					oreb,
					dreb,
					reb,
					ast,
					stl,
					blk,
					tov,
					pf,
					pts,
					plus_minus: pts - otherScore,
					ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
					efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
					season: String(year),
					league: 'cba',
					synced: 0
				});

				let playerPtsSum = 0;
				const seenPlayerIds = new Map();
				for (const p of players) {
					const pStats = p.statistics || {};
					const rawPlayerName = p.playerName || '';
					const pPts = Number(pStats.pts ?? 0);
					playerPtsSum += pPts;

					let basePlayerId = p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-');
					if (!basePlayerId) basePlayerId = 'unknown-player';

					let finalPlayerId = basePlayerId;
					const count = seenPlayerIds.get(basePlayerId) || 0;
					if (count > 0) {
						finalPlayerId = `${basePlayerId}-${count + 1}`;
					}
					seenPlayerIds.set(basePlayerId, count + 1);

					const pFgm = Number(pStats.fgm ?? 0);
					const pFga = Number(pStats.fga ?? 0);
					const pFg3m = Number(pStats.fg3m ?? 0);
					const pFg3a = Number(pStats.fg3a ?? 0);
					const pFtm = Number(pStats.ftm ?? 0);
					const pFta = Number(pStats.fta ?? 0);
					const pOreb = Number(pStats.oreb ?? 0);
					const pDreb = Number(pStats.dreb ?? 0);
					const pReb = Number(pStats.reb ?? 0);
					const pAst = Number(pStats.ast ?? 0);
					const pStl = Number(pStats.stl ?? 0);
					const pBlk = Number(pStats.blk ?? 0);
					const pTov = Number(pStats.tov ?? 0);
					const pPf = Number(pStats.pf ?? 0);

					allPlayers.push({
						game_id: gameId,
						player_id: finalPlayerId,
						player_name: BaseNormalizer.cleanString(rawPlayerName),
						normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
						team_id: canonicalTeamId,
						team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
						team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
						start_position: '',
						comment: '',
						min: pStats.min ? String(BaseNormalizer.parseMinutesToFloat(pStats.min)) : null,
						fgm: pFgm,
						fga: pFga,
						fg_pct: pFga > 0 ? Number((pFgm / pFga).toFixed(3)) : 0.0,
						fg3m: pFg3m,
						fg3a: pFg3a,
						fg3_pct: pFg3a > 0 ? Number((pFg3m / pFg3a).toFixed(3)) : 0.0,
						ftm: pFtm,
						fta: pFta,
						ft_pct: pFta > 0 ? Number((pFtm / pFta).toFixed(3)) : 0.0,
						oreb: pOreb,
						dreb: pDreb,
						reb: pReb,
						ast: pAst,
						stl: pStl,
						blk: pBlk,
						tov: pTov,
						pf: pPf,
						pts: pPts,
						plus_minus: Number(pStats.plus_minus ?? 0.0),
						ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
						efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
						game_score: BaseNormalizer.calculateGameScore(
							pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
						),
						season: String(year),
						league: 'cba',
						synced: 0
					});
				}

				// Points Reconciliation: Check for variance between team total score and player point sums.
				// CBA official scores stay authoritative and the difference lands on a Team/Bench row.
				const variance = pts - playerPtsSum;
				if (variance !== 0 && pts > 0) {
					allPlayers.push({
						game_id: gameId,
						player_id: `${canonicalTeamId}_team`,
						player_name: 'Team/Bench',
						normalized_name: 'Team/Bench',
						team_id: canonicalTeamId,
						team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
						team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
						start_position: '',
						comment: 'Points Variance Reconciliation',
						min: '0.0',
						fgm: 0,
						fga: 0,
						fg_pct: 0.0,
						fg3m: 0,
						fg3a: 0,
						fg3_pct: 0.0,
						ftm: 0,
						fta: 0,
						ft_pct: 0.0,
						oreb: 0,
						dreb: 0,
						reb: 0,
						ast: 0,
						stl: 0,
						blk: 0,
						tov: 0,
						pf: 0,
						pts: variance,
						plus_minus: 0.0,
						ts_pct: 0.0,
						efg_pct: 0.0,
						game_score: variance,
						season: String(year),
						league: 'cba',
						synced: 0
					});
				}
			};

			processCbaTeam(rawData.homeTeam, awayScore);
			processCbaTeam(rawData.awayTeam, homeScore);
		} catch (error) {
			console.error(`❌ Failed to transform CBA file ${filePath}:`, error);
			throw error;
		}
	}

	return { players: allPlayers, teams: allTeams, competitions, catalog_teams: [...catalogTeams.values()], team_aliases: [...teamAliases.values()], catalog_players: [...catalogPlayers.values()], games };
}
