import fs from 'fs/promises';
import path from 'path';
import { BaseNormalizer } from '#utils';
import { filterWindowFiles } from '../../utils/refreshWindow.mjs';

/**
 * @description Canonical B.League team slug mapping, keyed by upper-cased team name.
 * Loaded from `config/bleague_team_mappings.json`.
 * @typedef {Record<string, string>} BLeagueTeamMappings
 */

/**
 * @description Flat database-ready arrays produced from raw B.League box scores.
 * @typedef {Object} BLeagueTransformResult
 * @property {Record<string, any>[]} players - Flat `player_game_stats` rows (incl. Team/Bench reconciliation rows)
 * @property {Record<string, any>[]} teams - Flat `team_game_stats` rows
 * @property {Record<string, any>[]} competitions - Competition catalog rows
 * @property {Record<string, any>[]} catalog_teams - Canonical team catalog rows
 * @property {Record<string, any>[]} team_aliases - Team name aliases
 * @property {Record<string, any>[]} catalog_players - Canonical player catalog rows
 * @property {Record<string, any>[]} games - Game catalog rows
 * @property {{competition_id: string, season_id: string}[]} [authoritative_catalog_scopes] - Competition/season
 * scopes whose game list is a complete catalog snapshot, so the loader may prune rows absent from it
 */

/**
 * @description Loads the B.League canonical team slug mappings from
 * `config/bleague_team_mappings.json`, keyed by upper-cased team name.
 * @returns {Promise<BLeagueTeamMappings>} Mapping of upper-cased team names to canonical slugs
 * @throws {Error} If the mapping file cannot be read or parsed
 */
export async function loadBLeagueMappings() {
	const mappingPath = path.resolve('config/bleague_team_mappings.json');
	const mappingContent = await fs.readFile(mappingPath, 'utf8');
	const parsed = JSON.parse(mappingContent);
	/** @type {BLeagueTeamMappings} */
	const mappings = {};
	for (const [key, value] of Object.entries(parsed)) {
		mappings[key.toUpperCase().trim()] = value;
	}
	return mappings;
}

/**
 * @description Resolves a raw B.League team name to its canonical slug using the
 * configured mappings, falling back to a generic slugifier for unknown teams.
 * @param {string} rawName - Raw team name from the payload (e.g. `SEAHORSES MIKAWA`)
 * @param {BLeagueTeamMappings} mappings - Upper-cased team name to slug mapping
 * @returns {string} Canonical team slug (e.g. `seahorses-mikawa`)
 */
function resolveBLeagueTeam(rawName, mappings) {
	const clean = BaseNormalizer.cleanString(rawName);
	const upper = clean.toUpperCase();
	if (mappings[upper]) {
		return mappings[upper];
	}
	return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
}

/**
 * @description Transforms raw B.League box score JSON payloads (unified shape produced by
 * `BLeagueScraper.request`) into clean, database-ready flat rows.
 *
 * Team totals stay authoritative: the official team row supplies the team counts and the real
 * game length. Player rows never rebuild those totals, because the provider attributes some
 * rebounds and turnovers to the team rather than to a player (B.League 2026: 419/429/457 of
 * 464 team rows lose rebounds and 220/464 lose turnovers when summed from players). Whenever
 * the official team score differs from the sum of player points, the variance is emitted as a
 * `Team/Bench` reconciliation row so box scores remain internally consistent without mutating
 * official statistics.
 *
 * @param {string} rawDir - Directory containing the raw unified box score JSON files
 * @param {string|number} year - The season start year (e.g. `2024`)
 * @returns {Promise<BLeagueTransformResult>} Mapped collection containing player and team rows
 * @throws {Error} If reading or transforming a raw file fails
 */
export async function transformBLeague(rawDir, year, options = {}) {
	let files = [];
	let rawDirMissing = false;
	try {
		files = await fs.readdir(rawDir);
	} catch (error) {
		rawDirMissing = true;
		console.warn(`⚠️ Raw B.League directory does not exist: ${rawDir}; continuing with schedule-only catalog data when available.`);
	}

	// Side-cache subdirectories (e.g. `payloads/`) never end in `.json`, so the flat
	// scan below only ever picks up unified game files.
	// A refresh window limits the pass to the games that can still change.
	const jsonFiles = filterWindowFiles(files, options.windowIds ?? null);
	console.log(`📂 Found ${jsonFiles.length} raw JSON files to transform.`);

	/** @type {BLeagueTeamMappings} */
	let mappings = {};
	try {
		mappings = await loadBLeagueMappings();
	} catch (error) {
		console.warn('⚠️ Could not load B.League team mappings:', error.message);
	}

	/** @type {Record<string, any>[]} */
	const allPlayers = [];
	/** @type {Record<string, any>[]} */
	const allTeams = [];
	const competitions = [{ id: 'bleague', name: 'B.LEAGUE', type: 'league' }];
	const catalogTeams = new Map();
	const teamAliases = new Map();
	const catalogPlayers = new Map();
	const gamesById = new Map();

	for (const fileName of jsonFiles) {
		const filePath = path.join(rawDir, fileName);
		try {
			const content = await fs.readFile(filePath, 'utf8');
			const rawData = JSON.parse(content);

			if (!rawData) {
				continue;
			}

			if (BaseNormalizer.isGameUnplayed(rawData, 'bleague')) {
				console.log(`⏭️ [Transform] Skipping unplayed/future game: ${fileName}`);
				continue;
			}

			const gameId = String(rawData.gameId || '').trim();
			if (!gameId) continue;

			const homeScore = BaseNormalizer.toNullableNumber(rawData.homeTeam?.score);
			const awayScore = BaseNormalizer.toNullableNumber(rawData.awayTeam?.score);
			const homeTeamId = resolveBLeagueTeam(rawData.homeTeam?.teamName || '', mappings);
			const awayTeamId = resolveBLeagueTeam(rawData.awayTeam?.teamName || '', mappings);
			for (const [teamId, teamObj] of [[homeTeamId, rawData.homeTeam], [awayTeamId, rawData.awayTeam]]) {
				if (!teamObj?.teamName || !teamId) continue;
				catalogTeams.set(teamId, { id: teamId, canonical_name: BaseNormalizer.cleanString(teamObj.teamName), abbreviation: teamObj.teamId ? String(teamObj.teamId).trim() : null, country_code: 'JP', primary_domestic_league_id: 'bleague' });
				teamAliases.set(String(teamObj.teamName).trim().toUpperCase(), { alias: String(teamObj.teamName).trim(), team_id: teamId });
				if (teamObj.teamId) teamAliases.set(String(teamObj.teamId).trim().toUpperCase(), { alias: String(teamObj.teamId).trim(), team_id: teamId });
				for (const player of teamObj.players || []) {
					if (!player.playerId || !player.playerName) continue;
					catalogPlayers.set(String(player.playerId), { id: String(player.playerId), canonical_name: BaseNormalizer.cleanString(player.playerName), normalized_name: BaseNormalizer.normalizeName(player.playerName) });
				}
			}
			if (homeTeamId && awayTeamId && rawData.gameDate) gamesById.set(gameId, {
				id: gameId, competition_id: 'bleague', season_id: String(rawData.season || year), game_date: String(rawData.gameDate).slice(0, 10),
				home_team_id: homeTeamId, away_team_id: awayTeamId,
				home_score: homeScore, away_score: awayScore,
				game_state: gamesById.get(gameId)?.game_state === 'forfeit' ? 'forfeit' : 'final', scheduled_start: null
			});

			const processBLeagueTeam = (teamObj, otherScore) => {
				if (!teamObj) return;
				const rawTeamName = teamObj.teamName || '';
				const canonicalTeamId = resolveBLeagueTeam(rawTeamName, mappings);

				const players = teamObj.players || [];
				const teamStat = (field) => BaseNormalizer.sumNullableNumbers(players.map((player) => player.statistics?.[field]));
				// The official team row is authoritative when it publishes a count: rebounds and
				// turnovers include team-level events (dead-ball rebounds, team turnovers) that the
				// provider never assigns to a player, so summing player rows undercounts them.
				// Player sums remain the fallback for rows the provider leaves blank.
				const providerCounts = teamObj.providerMetrics?.teamCounts || {};
				const teamCount = (field) => typeof providerCounts[field] === 'number' ? providerCounts[field] : teamStat(field);
				const fgm = teamCount('fgm');
				const fga = teamCount('fga');
				const fg3m = teamCount('fg3m');
				const fg3a = teamCount('fg3a');
				const ftm = teamCount('ftm');
				const fta = teamCount('fta');
				const oreb = teamCount('oreb');
				const dreb = teamCount('dreb');
				const reb = teamCount('reb');
				const ast = teamCount('ast');
				const stl = teamCount('stl');
				const blk = teamCount('blk');
				const tov = teamCount('tov');
				const pf = teamCount('pf');
				const pts = BaseNormalizer.toNullableNumber(teamObj.score);
				// `PlayTime` carries the real game length (200:00, 225:00, ...). The hardcoded
				// regulation total would hide overtime from every team-minute denominator.
				const providerPlayTime = teamObj.providerMetrics?.playTime;
				const teamMinutes = typeof providerPlayTime === 'string' && /^\d+:\d{2}$/.test(providerPlayTime) ? providerPlayTime : '200:00';

				allTeams.push({
					game_id: gameId,
					team_id: canonicalTeamId,
					team_name: BaseNormalizer.cleanString(rawTeamName),
					team_abbreviation: teamObj.teamId || canonicalTeamId.substring(0, 4).toUpperCase(),
					team_city: BaseNormalizer.cleanString(rawTeamName).split(' ')[0] || '',
					min: teamMinutes,
					fgm,
					fga,
					fg_pct: BaseNormalizer.calculateNullableRate(fgm, fga),
					fg3m,
					fg3a,
					fg3_pct: BaseNormalizer.calculateNullableRate(fg3m, fg3a),
					ftm,
					fta,
					ft_pct: BaseNormalizer.calculateNullableRate(ftm, fta),
					oreb,
					dreb,
					reb,
					ast,
					stl,
					blk,
					tov,
					pf,
					pts,
					plus_minus: pts === null || otherScore === null ? null : pts - otherScore,
					ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
					efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
					// Preserve provider measurements with provenance; don't mix them with player-summed box stats.
					provider_metrics: teamObj.providerMetrics ? JSON.stringify(teamObj.providerMetrics) : null,
					season: String(year),
					league: 'bleague',
					synced: 0
				});

				const playerPts = [];
				const seenPlayerIds = new Map();
				for (const p of players) {
					const pStats = p.statistics || {};
					const rawPlayerName = p.playerName || '';
					const pPts = BaseNormalizer.toNullableNumber(pStats.pts);
					playerPts.push(pPts);

					let basePlayerId = p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-');
					if (!basePlayerId) basePlayerId = 'unknown-player';

					let finalPlayerId = basePlayerId;
					const count = seenPlayerIds.get(basePlayerId) || 0;
					if (count > 0) {
						finalPlayerId = `${basePlayerId}-${count + 1}`;
					}
					seenPlayerIds.set(basePlayerId, count + 1);

					const pFgm = BaseNormalizer.toNullableNumber(pStats.fgm);
					const pFga = BaseNormalizer.toNullableNumber(pStats.fga);
					const pFg3m = BaseNormalizer.toNullableNumber(pStats.fg3m);
					const pFg3a = BaseNormalizer.toNullableNumber(pStats.fg3a);
					const pFtm = BaseNormalizer.toNullableNumber(pStats.ftm);
					const pFta = BaseNormalizer.toNullableNumber(pStats.fta);
					const pOreb = BaseNormalizer.toNullableNumber(pStats.oreb);
					const pDreb = BaseNormalizer.toNullableNumber(pStats.dreb);
					const pReb = BaseNormalizer.toNullableNumber(pStats.reb);
					const pAst = BaseNormalizer.toNullableNumber(pStats.ast);
					const pStl = BaseNormalizer.toNullableNumber(pStats.stl);
					const pBlk = BaseNormalizer.toNullableNumber(pStats.blk);
					const pTov = BaseNormalizer.toNullableNumber(pStats.tov);
					const pPf = BaseNormalizer.toNullableNumber(pStats.pf);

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
						fg_pct: BaseNormalizer.calculateNullableRate(pFgm, pFga),
						fg3m: pFg3m,
						fg3a: pFg3a,
						fg3_pct: BaseNormalizer.calculateNullableRate(pFg3m, pFg3a),
						ftm: pFtm,
						fta: pFta,
						ft_pct: BaseNormalizer.calculateNullableRate(pFtm, pFta),
						oreb: pOreb,
						dreb: pDreb,
						reb: pReb,
						ast: pAst,
						stl: pStl,
						blk: pBlk,
						tov: pTov,
						pf: pPf,
						pts: pPts,
						plus_minus: BaseNormalizer.toNullableNumber(pStats.plus_minus),
						ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
						efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
						game_score: BaseNormalizer.calculateGameScore(
							pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
						),
						season: String(year),
						league: 'bleague',
						synced: 0
					});
				}

				// Points Reconciliation: Check for variance between team total score and player point sums.
				// B.League box scores occasionally carry shot-chart inconsistencies, so the official
				// team score stays authoritative and the difference lands on a Team/Bench row.
				const playerPtsSum = BaseNormalizer.sumNullableNumbers(playerPts);
				const variance = pts === null || playerPtsSum === null ? null : pts - playerPtsSum;
				if (variance !== null && variance !== 0 && pts > 0) {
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
						fgm: null,
						fga: null,
						fg_pct: null,
						fg3m: null,
						fg3a: null,
						fg3_pct: null,
						ftm: null,
						fta: null,
						ft_pct: null,
						oreb: null,
						dreb: null,
						reb: null,
						ast: null,
						stl: null,
						blk: null,
						tov: null,
						pf: null,
						pts: variance,
						plus_minus: null,
						ts_pct: null,
						efg_pct: null,
						game_score: null,
						season: String(year),
						league: 'bleague',
						synced: 0
					});
				}
			};

			processBLeagueTeam(rawData.homeTeam, awayScore);
			processBLeagueTeam(rawData.awayTeam, homeScore);
		} catch (error) {
			console.error(`❌ Failed to transform B.League file ${filePath}:`, error);
			throw error;
		}
	}

	// Schedule feeds provide a local JST calendar date but no trustworthy start instant.
	// Keep that date as-is and leave scheduled_start null instead of inventing a UTC time.
	// The caller owns schedule loading so a test or scratch directory never inherits the
	// production B.League schedule; schedule data stays optional for historical transforms.
	const schedule = options.schedule;
	const scheduleGames = Array.isArray(schedule) ? schedule : (Array.isArray(schedule?.data) ? schedule.data : []);
	if (rawDirMissing && scheduleGames.length === 0) {
		return { players: [], teams: [], competitions: [], catalog_teams: [], team_aliases: [], catalog_players: [], games: [] };
	}
	for (const fixture of scheduleGames) {
		const scheduleKey = String(fixture.scheduleKey || fixture.schedule_key || '').trim();
		const gameId = String(fixture.gameId || (scheduleKey ? `BLEAGUE${year}_${scheduleKey}` : '')).trim();
		const gameDate = String(fixture.gameDate || fixture.game_date || '').slice(0, 10);
		const homeName = String(fixture.homeTeamName || fixture.home_team_name || fixture.homeTeam?.teamName || '').trim();
		const awayName = String(fixture.awayTeamName || fixture.away_team_name || fixture.awayTeam?.teamName || '').trim();
		if (!gameId || !gameDate || !homeName || !awayName) continue;
		const homeTeamId = resolveBLeagueTeam(homeName, mappings);
		const awayTeamId = resolveBLeagueTeam(awayName, mappings);
		for (const [teamId, name, abbreviation] of [
			[homeTeamId, homeName, fixture.homeTeam?.teamId || fixture.homeTeamAbbreviation || null],
			[awayTeamId, awayName, fixture.awayTeam?.teamId || fixture.awayTeamAbbreviation || null],
		]) {
			const prior = catalogTeams.get(teamId) || {};
			catalogTeams.set(teamId, {
				...prior, id: teamId, canonical_name: prior.canonical_name || BaseNormalizer.cleanString(name),
				abbreviation: abbreviation ? String(abbreviation).trim() : (prior.abbreviation || null),
				country_code: 'JP', primary_domestic_league_id: 'bleague'
			});
			teamAliases.set(name.toUpperCase(), { alias: name, team_id: teamId });
		}
		const priorGame = gamesById.get(gameId);
		// A forfeit is an awarded result, not a played game: it carries no box score and no
		// play-by-play, so it is recorded as its own state instead of `final`. Otherwise every
		// reconciliation of final rows against played data reports it as a missing capture.
		const isForfeit = Boolean(
			fixture.isForfeit
			|| fixture.gameState === 'forfeit'
			|| fixture.game_state === 'forfeit'
			|| /不戦勝|不戦敗/i.test(String(fixture.sourceStatus || ''))
			|| priorGame?.game_state === 'forfeit'
		);
		const isFinal = !isForfeit && Boolean(fixture.isFinal || fixture.gameState === 'final' || fixture.game_state === 'final' || priorGame);
		const homeScore = Number(fixture.homeScore ?? fixture.home_score);
		const awayScore = Number(fixture.awayScore ?? fixture.away_score);
		const isSpecialEvent = Boolean(fixture.isSpecialEvent || fixture.is_special_event);
		const eventName = fixture.eventName || fixture.event_name || null;
		// A box score exists only after the game was played, so the date it records is the date the
		// game happened. The day-scoped schedule feed reports rounds one calendar year ahead (see
		// `bleague_year_shift.mjs`) and stamps its own requested day on every card, so it must never
		// overwrite a date a box score already establishes. Report the disagreement instead of
		// silently preferring either side.
		const playedDate = priorGame?.game_date ? String(priorGame.game_date).slice(0, 10) : null;
		if (playedDate && playedDate !== gameDate) {
			console.warn(`⚠️ [Transform] Schedule date ${gameDate} for ${gameId} disagrees with the box score date ${playedDate}; keeping the box score date.`);
		}
		gamesById.set(gameId, {
			...(priorGame || {}), id: gameId, competition_id: 'bleague', season_id: String(fixture.season || year),
			game_date: playedDate || gameDate, home_team_id: homeTeamId, away_team_id: awayTeamId,
			home_score: priorGame?.home_score ?? (Number.isFinite(homeScore) ? homeScore : null),
			away_score: priorGame?.away_score ?? (Number.isFinite(awayScore) ? awayScore : null),
			event_type: isSpecialEvent ? 'special_event' : 'league_game', event_name: eventName,
			is_special_event: isSpecialEvent ? 1 : 0,
			game_state: isForfeit ? 'forfeit' : isFinal ? 'final' : (['live', 'postponed', 'cancelled'].includes(fixture.gameState) ? fixture.gameState : 'scheduled'),
			scheduled_start: fixture.scheduled_start || fixture.scheduledStart || null
		});
	}

	const games = [...gamesById.values()].sort((a, b) => a.game_date.localeCompare(b.game_date) || a.id.localeCompare(b.id));
	const result = { players: allPlayers, teams: allTeams, competitions, catalog_teams: [...catalogTeams.values()], team_aliases: [...teamAliases.values()], catalog_players: [...catalogPlayers.values()], games };
	// Only a payload the harvest finished without a failed daily request describes every fixture the
	// provider published, so only then may the loader delete games this snapshot does not contain.
	// A partial capture is loaded by upsert alone; the stale rows stay visible instead of being lost.
	if (schedule && schedule.complete === true) {
		result.authoritative_catalog_scopes = [{ competition_id: 'bleague', season_id: String(schedule.season || year) }];
	} else {
		console.warn(`⚠️ [Transform] B.League ${year} schedule capture is ${schedule ? 'incomplete' : 'absent'}; the loader will upsert without pruning stale catalog rows.`);
	}
	return result;
}
