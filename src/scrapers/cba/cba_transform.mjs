import fs from 'fs/promises';
import path from 'path';
import { BaseNormalizer, resolveTeamGameMinutes, formatTeamMinutes } from '#utils';
import { buildCbaTeamLabels } from './cba_team_names.mjs';
import { filterWindowFiles } from '../../utils/refreshWindow.mjs';

/**
 * @description Regulation team-minute total for a 40-minute CBA game. The provider payload
 * carries no team-level duration, so the roster is the only record of extra periods.
 * @type {number}
 */
const REGULATION_TEAM_MINUTES = 200;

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
 * @param {{schedule?: Record<string, any>[]}} [options] - Optional official schedule records for metadata repair.
 * @returns {Promise<CbaTransformResult>} Mapped collection containing player and team rows
 * @throws {Error} If reading or transforming a raw file fails
 */
export async function transformCBA(rawDir, year, options = {}) {
	let files = [];
	try {
		files = await fs.readdir(rawDir);
	} catch (error) {
		console.warn(`⚠️ Raw CBA directory does not exist: ${rawDir}`);
		return { players: [], teams: [], competitions: [], catalog_teams: [], team_aliases: [], catalog_players: [], games: [], quarantined_games: [] };
	}

	// Side-cache subdirectories (e.g. `payloads/`) never end in `.json`, so the flat
	// scan below only ever picks up unified game files.
	// A refresh window limits the pass to the games that can still change.
	const jsonFiles = filterWindowFiles(files, options.windowIds ?? null);
	console.log(`📂 Found ${jsonFiles.length} raw JSON files to transform.`);

	/** @type {CbaTeamMappings} */
	let mappings = {};
	try {
		mappings = await loadCBAMappings();
	} catch (error) {
		console.warn('⚠️ Could not load CBA team mappings:', error.message);
	}
	// The catalog identifies these teams by slug, so the readable label and the short code
	// are derived from the slugs the mapping file curates. A team it has never seen keeps
	// the feed's own name and gets no code.
	const teamLabels = buildCbaTeamLabels(Object.values(mappings));
	/**
	 * @description Readable catalog label for one canonical team slug.
	 * @param {string} slug - Canonical team slug
	 * @param {string} fallback - Name the feed published
	 * @returns {{name: string, abbreviation: string|null}} Label pair
	 */
	const labelFor = (slug, fallback) => teamLabels.get(slug)
		?? { name: BaseNormalizer.cleanString(fallback), abbreviation: null };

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
	const quarantinedGames = [];
	const payloadCache = new Map();
	try {
		const payloadDir = path.resolve(path.dirname(rawDir), String(year), 'payloads');
		for (const payloadFile of await fs.readdir(payloadDir)) {
			if (!payloadFile.endsWith('.json')) continue;
			const payload = JSON.parse(await fs.readFile(path.join(payloadDir, payloadFile), 'utf8'));
			payloadCache.set(path.basename(payloadFile, '.json'), payload);
		}
	} catch (error) {
		// Older archives may not preserve the official per-game payload side cache.
	}
	let scheduleGames = Array.isArray(options.schedule) ? options.schedule : [];
	if (scheduleGames.length === 0) {
		const scheduleDir = path.resolve(path.dirname(rawDir), 'schedule', String(year));
		try {
			const snapshots = (await fs.readdir(scheduleDir))
				.filter((file) => file.startsWith('official_') && file.endsWith('.json'))
				.sort()
			const scheduleById = new Map();
			for (const snapshotFile of snapshots.reverse()) {
				const snapshot = JSON.parse(await fs.readFile(path.join(scheduleDir, snapshotFile), 'utf8'));
				const candidateGames = Array.isArray(snapshot.games) ? snapshot.games : [];
				// Merge immutable snapshots by official ID. Newest records take precedence,
				// while smaller focused harvests cannot discard older archive coverage.
				for (const game of candidateGames) {
					const scheduleId = String(game.scheduleId || '').trim();
					if (scheduleId && !scheduleById.has(scheduleId)) scheduleById.set(scheduleId, game);
				}
			}
			scheduleGames = [...scheduleById.values()];
		} catch (error) {
			// Schedule snapshots are optional for older caches; incomplete records will be quarantined below.
		}
	}
	const scheduleById = new Map(scheduleGames.map((game) => [String(game.scheduleId || '').trim(), game]));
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

			const scheduleId = gameId.split('_').at(-1) || '';
			const providerPayload = payloadCache.get(scheduleId) || null;
			const scheduleGame = scheduleById.get(scheduleId);
			const pbpMetadata = pbpTeamIds.get(scheduleId);
			const homeRawId = String(rawData.homeTeam?.teamId || pbpMetadata?.homeTeamId || scheduleGame?.homeTeamId || '');
			const awayRawId = String(rawData.awayTeam?.teamId || pbpMetadata?.awayTeamId || scheduleGame?.visitingTeamId || '');
			const homeTeamName = BaseNormalizer.cleanString(rawData.homeTeam?.teamName || scheduleGame?.homeTeamName || '');
			const awayTeamName = BaseNormalizer.cleanString(rawData.awayTeam?.teamName || scheduleGame?.visitingTeamName || '');
			const gameDate = rawData.gameDate || scheduleGame?.gameDate || '';
			const homeScore = BaseNormalizer.toNullableNumber(rawData.homeTeam?.score ?? scheduleGame?.homeScore);
			const awayScore = BaseNormalizer.toNullableNumber(rawData.awayTeam?.score ?? scheduleGame?.visitingScore);
			const homeTeamId = homeTeamName ? resolveCBATeam(homeTeamName, mappings) : '';
			const awayTeamId = awayTeamName ? resolveCBATeam(awayTeamName, mappings) : '';
			const mappedSlugByName = new Map(Object.entries(mappings).map(([name, id]) => [name, id]));
			const mappedHomeId = homeTeamId || mappedSlugByName.get(homeTeamName.toUpperCase()) || '';
			const mappedAwayId = awayTeamId || mappedSlugByName.get(awayTeamName.toUpperCase()) || '';
			const resolvedHomeName = homeTeamName;
			const resolvedAwayName = awayTeamName;
			if (!mappedHomeId || !mappedAwayId || !resolvedHomeName || !resolvedAwayName || !gameDate) {
				quarantinedGames.push({
					game_id: gameId,
					reason: 'incomplete_game_identity',
					home_team_id: mappedHomeId || null,
					away_team_id: mappedAwayId || null,
					home_team_name: resolvedHomeName || null,
					away_team_name: resolvedAwayName || null,
					game_date: gameDate ? String(gameDate).slice(0, 10) : null,
				});
				continue;
			}
			for (const [teamId, rawId, teamObj, resolvedName] of [[mappedHomeId, homeRawId, rawData.homeTeam, resolvedHomeName], [mappedAwayId, awayRawId, rawData.awayTeam, resolvedAwayName]]) {
				const mappedName = resolvedName || teamObj?.teamName || '';
				const canonicalName = BaseNormalizer.cleanString(mappedName);
				const label = labelFor(teamId, canonicalName);
				catalogTeams.set(teamId, { id: teamId, canonical_name: label.name, abbreviation: label.abbreviation, country_code: 'CN', primary_domestic_league_id: 'cba' });
				teamAliases.set(canonicalName.toUpperCase(), { alias: canonicalName, team_id: teamId });
				if (resolvedName) teamAliases.set(String(resolvedName).trim().toUpperCase(), { alias: String(resolvedName).trim(), team_id: teamId });
				if (rawId) teamAliases.set(rawId.toUpperCase(), { alias: rawId, team_id: teamId });
				for (const player of teamObj?.players || []) {
					if (!player.playerId || !player.playerName) continue;
					catalogPlayers.set(String(player.playerId), { id: String(player.playerId), canonical_name: BaseNormalizer.cleanString(player.playerName), normalized_name: BaseNormalizer.normalizeName(player.playerName) });
				}
			}
			games.push({
				id: gameId, competition_id: scheduleGame?.competitionId || (rawData.competitionId === 'cba_club_cup' ? 'cba_club_cup' : 'cba'), season_id: String(rawData.season || year), game_date: String(gameDate).slice(0, 10),
				home_team_id: mappedHomeId, away_team_id: mappedAwayId,
				home_score: homeScore, away_score: awayScore,
				game_state: ((Number(homeScore) === 20 && Number(awayScore) === 0)
					|| (Number(homeScore) === 0 && Number(awayScore) === 20))
					&& !(rawData.homeTeam?.players?.length || rawData.awayTeam?.players?.length)
					? 'forfeit'
					: scheduleGame?.isFinal || (homeScore !== null && awayScore !== null) ? 'final' : 'scheduled',
				scheduled_start: scheduleGame?.scheduledStart ?? null,
				event_type: scheduleGame?.isSpecialEvent || rawData.isSpecialEvent ? 'special_event' : 'league_game',
				event_name: scheduleGame?.eventName || (rawData.isSpecialEvent ? (rawData.eventName || 'CBA Club Cup') : null),
				is_special_event: scheduleGame?.isSpecialEvent || rawData.isSpecialEvent ? 1 : 0
			});

			const processCbaTeam = (teamObj, otherScore, canonicalTeamId, resolvedName, rawTeamId, rawTeamKey) => {
				if (!teamObj) return;
				const rawTeamName = resolvedName;
				const label = labelFor(canonicalTeamId, rawTeamName);
				// The provider's numeric team id is an identifier, not a short code: the slate
				// prints this column, so it carries the team's own code instead.
				const teamAbbreviation = label.abbreviation ?? '';

				const players = teamObj.players || [];
				const teamStat = (field) => {
					if (teamObj.statistics && Object.hasOwn(teamObj.statistics, field)) {
						return BaseNormalizer.toNullableNumber(teamObj.statistics[field]);
					}
					return BaseNormalizer.sumNullableNumbers(players.map(player => player.statistics?.[field]));
				};
				const sourceRows = providerPayload?.[rawTeamKey] || [];
				// Per-game starter flags from the official `data-count` rows. The unified raw
				// capture may predate the parser carrying `isStarter`, so the provider payload is
				// the fallback lineage for archived seasons.
				const starterById = new Map();
				// Exact played seconds: the unified raw capture keeps only the rounded
				// `MM:SS` string, so the provider `data-count` row is the fallback
				// lineage for archived seasons, exactly as it is for starters.
				const upTimeById = new Map();
				for (const row of sourceRows) {
					if (!row || row.playerId === null || row.playerId === undefined) continue;
					starterById.set(String(row.playerId), Number(row.gameStart) === 1);
					const upTime = BaseNormalizer.toNullableNumber(row.upTime);
					if (upTime !== null) upTimeById.set(String(row.playerId), upTime);
				}
				const teamOnlySummary = sourceRows.find((row) => row?.playerId === null || row?.playerId === undefined) || null;
				const withTeamResidual = (field, sourceField) => {
					const playerTotal = teamStat(field);
					if (playerTotal === null) return null;
					const residual = BaseNormalizer.toNullableNumber(teamOnlySummary?.[sourceField]);
					return residual === null ? playerTotal : playerTotal + residual;
				};
				const fgm = teamStat('fgm'), fga = teamStat('fga'), fg3m = teamStat('fg3m'), fg3a = teamStat('fg3a');
				const ftm = teamStat('ftm'), fta = teamStat('fta');
				const oreb = withTeamResidual('oreb', 'reboundsOffensive'), dreb = withTeamResidual('dreb', 'reboundsDefensive');
				const reb = withTeamResidual('reb', 'rebounds'), ast = teamStat('ast'), stl = teamStat('stl'), blk = teamStat('blk');
				const tov = withTeamResidual('tov', 'turnovers'), pf = teamStat('pf');
				const pts = BaseNormalizer.toNullableNumber(teamObj.score);
				const knownOtherScore = BaseNormalizer.toNullableNumber(otherScore);
				const teamPlayerMinutes = players.reduce((sum, player) => sum + BaseNormalizer.parseMinutesToFloat(player.statistics?.min), 0);
				const gameMinutes = resolveTeamGameMinutes(REGULATION_TEAM_MINUTES, teamPlayerMinutes);

				allTeams.push({
					game_id: gameId,
					team_id: canonicalTeamId,
					team_name: label.name,
					team_abbreviation: teamAbbreviation,
					team_city: label.name.split(' ')[0] || '',
					min: formatTeamMinutes(gameMinutes.minutes),
					fgm,
					fga,
					fg_pct: BaseNormalizer.calculateNullableRate(fgm, fga, 3),
					fg3m,
					fg3a,
					fg3_pct: BaseNormalizer.calculateNullableRate(fg3m, fg3a, 3),
					ftm,
					fta,
					ft_pct: BaseNormalizer.calculateNullableRate(ftm, fta, 3),
					oreb,
					dreb,
					reb,
					ast,
					stl,
					blk,
					tov,
					pf,
					pts,
					plus_minus: pts === null || knownOtherScore === null ? null : pts - knownOtherScore,
					ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
					efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
					season: String(year),
					league: 'cba',
					synced: 0
				});

				const playerPtsSum = BaseNormalizer.sumNullableNumbers(players.map(player => player.statistics?.pts));
				const seenPlayerIds = new Map();
				for (const p of players) {
					const pStats = p.statistics || {};
					const rawPlayerName = p.playerName || '';
					const pPts = BaseNormalizer.toNullableNumber(pStats.pts);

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
					// Exact provider seconds: period-start reconstruction cannot rebuild them
					// from the rounded `min` string.
					const pUpTime = BaseNormalizer.toNullableNumber(pStats.up_time)
						?? upTimeById.get(String(p.playerId)) ?? null;

					allPlayers.push({
						game_id: gameId,
						player_id: finalPlayerId,
						player_name: BaseNormalizer.cleanString(rawPlayerName),
						normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
						team_id: canonicalTeamId,
						team_abbreviation: teamAbbreviation,
						team_city: label.name.split(' ')[0] || '',
						// The box score is the only per-game starter source for CBA; downstream PBP
						// reconstruction seeds period-start lineups from this marker.
						start_position: (p.isStarter ?? starterById.get(String(p.playerId))) ? 'STARTER' : '',
						comment: '',
						min: pStats.min ? String(BaseNormalizer.parseMinutesToFloat(pStats.min)) : null,
						up_time: pUpTime,
						fgm: pFgm,
						fga: pFga,
						fg_pct: BaseNormalizer.calculateNullableRate(pFgm, pFga, 3),
						fg3m: pFg3m,
						fg3a: pFg3a,
						fg3_pct: BaseNormalizer.calculateNullableRate(pFg3m, pFg3a, 3),
						ftm: pFtm,
						fta: pFta,
						ft_pct: BaseNormalizer.calculateNullableRate(pFtm, pFta, 3),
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
						league: 'cba',
						synced: 0
					});
				}

				// Points Reconciliation: Check for variance between team total score and player point sums.
				// CBA official scores stay authoritative and the difference lands on a Team/Bench row.
				const variance = pts === null || playerPtsSum === null ? null : pts - playerPtsSum;
				if (variance !== null && variance !== 0 && pts > 0) {
					allPlayers.push({
						game_id: gameId,
						player_id: `${canonicalTeamId}_team`,
						player_name: 'Team/Bench',
						normalized_name: 'Team/Bench',
						team_id: canonicalTeamId,
						team_abbreviation: teamAbbreviation,
						team_city: label.name.split(' ')[0] || '',
						start_position: '',
						comment: 'Points Variance Reconciliation',
						min: null,
						up_time: null,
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
						game_score: variance,
						season: String(year),
						league: 'cba',
						synced: 0
					});
				}
			};

			processCbaTeam(rawData.homeTeam, awayScore, mappedHomeId, homeTeamName, homeRawId, 'homeCounts');
			processCbaTeam(rawData.awayTeam, homeScore, mappedAwayId, awayTeamName, awayRawId, 'visitingCounts');
		} catch (error) {
			console.error(`❌ Failed to transform CBA file ${filePath}:`, error);
			throw error;
		}
	}

	// The official schedule is the catalog source of truth. Add fixtures that do not
	// yet have box-score files so upcoming games are available to API clients while
	// keeping team/player statistics limited to observed box-score data.
	const transformedGameIds = new Set(games.map((game) => String(game.id)));
	for (const scheduleGame of scheduleGames) {
		const scheduleId = String(scheduleGame.scheduleId || '').trim();
		const gameId = `CBA${year}_${scheduleId}`;
		if (!scheduleId || transformedGameIds.has(gameId)) continue;
		const homeName = BaseNormalizer.cleanString(scheduleGame.homeTeamName || '');
		const awayName = BaseNormalizer.cleanString(scheduleGame.visitingTeamName || '');
		const homeRawId = String(scheduleGame.homeTeamId || '');
		const awayRawId = String(scheduleGame.visitingTeamId || '');
		const homeId = homeName ? resolveCBATeam(homeName, mappings) : '';
		const awayId = awayName ? resolveCBATeam(awayName, mappings) : '';
		const gameDate = String(scheduleGame.gameDate || '').slice(0, 10);
		if (!homeId || !awayId || !homeName || !awayName || !gameDate) {
			quarantinedGames.push({
				game_id: gameId,
				reason: 'incomplete_schedule_identity',
				home_team_id: homeId || null,
				away_team_id: awayId || null,
				home_team_name: homeName || null,
				away_team_name: awayName || null,
				game_date: gameDate || null,
			});
			continue;
		}
		for (const [teamId, teamName, rawId] of [[homeId, homeName, homeRawId], [awayId, awayName, awayRawId]]) {
			const label = labelFor(teamId, teamName);
			catalogTeams.set(teamId, { id: teamId, canonical_name: label.name, abbreviation: label.abbreviation, country_code: 'CN', primary_domestic_league_id: 'cba' });
			teamAliases.set(teamName.toUpperCase(), { alias: teamName, team_id: teamId });
			if (rawId) teamAliases.set(rawId.toUpperCase(), { alias: rawId, team_id: teamId });
		}
		const scoreValue = (value) => value === null || value === undefined || value === ''
			? null
			: Number.isFinite(Number(value)) ? Number(value) : null;
		games.push({
			id: gameId,
			competition_id: scheduleGame.competitionId || 'cba',
			season_id: String(year),
			game_date: gameDate,
			home_team_id: homeId,
			away_team_id: awayId,
			home_score: scoreValue(scheduleGame.homeScore),
			away_score: scoreValue(scheduleGame.visitingScore),
			game_state: ((Number(scheduleGame.homeScore) === 20 && Number(scheduleGame.visitingScore) === 0)
				|| (Number(scheduleGame.homeScore) === 0 && Number(scheduleGame.visitingScore) === 20))
				? 'forfeit'
				: scheduleGame.isFinal ? 'final' : Number(scheduleGame.status) === 2 ? 'live' : 'scheduled',
			scheduled_start: scheduleGame.scheduledStart ?? null,
			event_type: scheduleGame.isSpecialEvent ? 'special_event' : 'league_game',
			event_name: scheduleGame.eventName || null,
			is_special_event: scheduleGame.isSpecialEvent ? 1 : 0,
		});
		transformedGameIds.add(gameId);
	}

	return { players: allPlayers, teams: allTeams, competitions, catalog_teams: [...catalogTeams.values()], team_aliases: [...teamAliases.values()], catalog_players: [...catalogPlayers.values()], games, quarantined_games: quarantinedGames };
}
