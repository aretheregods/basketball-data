import fs from 'fs/promises';
import path from 'path';
import { BaseNormalizer, EuropeanEntityResolver, resolveTeamGameMinutes, formatTeamMinutes } from '#utils';
import { filterWindowFiles } from '../../utils/refreshWindow.mjs';

/**
 * @description Regulation team-minute total for the 40-minute FIBA competitions this
 * adapter handles. The European providers publish no team-level duration field at all, so
 * this is the only declared length available; overtime is recovered from the roster below.
 * @type {number}
 */
const REGULATION_TEAM_MINUTES = 200;

/** @param {unknown} value @returns {string} */
function normalizeScheduleTeamName(value) {
	return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * @description Converts an official Korisliiga display name to a stable catalog slug.
 * @param {unknown} value - Official English or Finnish team name.
 * @returns {string} Canonical lowercase slug.
 */
function normalizeKorisliigaTeamId(value) {
	return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
		.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * @description Normalizes known basket.fi box-score name variants before schedule matching.
 * @param {unknown} value - Raw box-score team name.
 * @returns {string} Normalized canonical comparison key.
 */
function normalizeKorisliigaBoxScoreName(value) {
	const key = normalizeScheduleTeamName(value);
	const knownProviderVariants = { tampereenpyrint: 'tampereenpyrinto', kipinbasket: 'kipinabasket' };
	return knownProviderVariants[key] || key;
}

/** @param {unknown} value @returns {string} */
function helsinkiLocalDate(value) {
	const date = new Date(String(value || ''));
	if (!Number.isFinite(date.getTime())) return '';
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Europe/Helsinki', year: 'numeric', month: '2-digit', day: '2-digit',
	}).formatToParts(date);
	const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
	return `${fields.year}-${fields.month}-${fields.day}`;
}

/**
 * @description Transforms European raw boxscore JSON payloads into clean, canonical database-ready arrays.
 * Handles entity resolution and populates referential supplemental structures.
 *
 * @param {string} rawDir - Directory containing the raw JSON files
 * @param {string|number} year - The season year
 * @returns {Promise<Object>} Mapped collection containing players, teams, and referential data
 */
export async function transformEurope(rawDir, year, options = {}) {
	const verifiedFinalGameIds = new Set((options.verifiedFinalGameIds || []).map(String));
	const requestedCompetitions = options.competitions
		? new Set((Array.isArray(options.competitions) ? options.competitions : String(options.competitions).split(','))
			.map(value => String(value).trim().toLowerCase()).filter(Boolean))
		: null;
	const schedules = options.schedules || (options.schedule ? [options.schedule] : []);
	let files = [];
	try {
		files = await fs.readdir(rawDir);
	} catch (error) {
		console.warn(`⚠️ Raw Europe directory does not exist: ${rawDir}`);
		return { players: [], teams: [] };
	}

	// A refresh window limits the pass to the games that can still change.
	const jsonFiles = filterWindowFiles(files, options.windowIds ?? null);
	const resolver = new EuropeanEntityResolver();

	const allPlayers = [];
	const allTeams = [];

	// Supplemental Europe tables
	/** @type {Map<string, Object>} */
	const competitionsMap = new Map();
	/** @type {Map<string, Object>} */
	const teamsMap = new Map();
	/** @type {Map<string, Object>} */
	const teamAliasesMap = new Map();
	const teamIdsByCompetitionAndCode = new Map();
	/** @type {Map<string, Object>} */
	const playersMap = new Map();
	/** @type {Map<string, Object>} */
	const gamesMap = new Map();
	const korisliigaScheduleByGameId = new Map();
	const korisliigaTeamRegistryById = new Map();
	const korisliigaTeamRegistryByCanonicalId = new Map();
	const korisliigaCanonicalTeamIdByName = new Map();
	for (const schedule of schedules) {
		if (String(schedule?.competitionId || '').toLowerCase() !== 'korisliiga') continue;
		for (const team of Array.isArray(schedule?.teams) ? schedule.teams : []) {
			const publicId = String(team?.public_id || '').trim();
			if (!publicId) continue;
			const canonicalName = String(team?.name_en || team?.name_fi || publicId).trim();
			const canonicalId = normalizeKorisliigaTeamId(canonicalName) || publicId;
			korisliigaTeamRegistryById.set(publicId, { ...team, canonical_name: canonicalName, canonical_id: canonicalId });
			korisliigaTeamRegistryByCanonicalId.set(canonicalId, { ...team, canonical_name: canonicalName, canonical_id: canonicalId });
			for (const name of [team?.name_en, team?.name_fi]) {
				const key = normalizeScheduleTeamName(name);
				if (key) korisliigaCanonicalTeamIdByName.set(key, canonicalId);
			}
		}
		const rows = Array.isArray(schedule?.games) ? schedule.games : Array.isArray(schedule?.data) ? schedule.data : [];
		for (const fixture of rows) {
			const publicId = String(fixture?.game_public_id || fixture?.identifier || fixture?.gameId || '').trim();
			if (publicId) korisliigaScheduleByGameId.set(publicId, fixture);
		}
	}

	for (const fileName of jsonFiles) {
		const filePath = path.join(rawDir, fileName);
		try {
			const content = await fs.readFile(filePath, 'utf8');
			const raw = JSON.parse(content);

			if (!raw || !raw.gameId) {
				continue;
			}

			const { gameId, competitionId, seasonId, gameDate } = raw;
			const isNullableStatLeague = ['bnxt', 'korisliiga', 'euroleague', 'eurocup'].includes(String(competitionId || '').toLowerCase());
			let { homeTeam, awayTeam } = raw;
			if (requestedCompetitions && !requestedCompetitions.has(String(competitionId || '').toLowerCase())) continue;

			// Rebind cached Korisliiga box scores to official schedule team_a/team_b.
			// FIBA scoresheet convention defines Team A as the home team, or the
			// first team listed for neutral-court games (Official Basketball Rules,
			// B.3.1: https://www.fiba.basketball/documents/official-basketball-rules/current.pdf).
			// The venue-city audit independently corroborates Team A for 160/204
			// fixtures; the remaining neutral/unknown-venue rows retain the official
			// Team A/B designation rather than deriving sides from box-score order.
			// The provider's boxscore.teams order flips; treating index 0 as home
			// reversed 38 of the 71 cached 2026-27 games.
			if (String(competitionId || '').toLowerCase() === 'korisliiga') {
				const publicId = String(gameId).split('_').at(-1) || '';
				const fixture = korisliigaScheduleByGameId.get(publicId);
				if (fixture) {
					const registryA = korisliigaTeamRegistryById.get(String(fixture.team_a_public_id || ''));
					const registryB = korisliigaTeamRegistryById.get(String(fixture.team_b_public_id || ''));
					const teamA = new Set([fixture.team_a_name_en, fixture.team_a_name_fi, registryA?.name_en, registryA?.name_fi].map(normalizeScheduleTeamName).filter(Boolean));
					const teamB = new Set([fixture.team_b_name_en, fixture.team_b_name_fi, registryB?.name_en, registryB?.name_fi].map(normalizeScheduleTeamName).filter(Boolean));
					const rawHomeKey = normalizeKorisliigaBoxScoreName(homeTeam?.teamName);
					const rawAwayKey = normalizeKorisliigaBoxScoreName(awayTeam?.teamName);
					const aSide = teamA.has(rawHomeKey) ? homeTeam : teamA.has(rawAwayKey) ? awayTeam : null;
					const bSide = teamB.has(rawHomeKey) ? homeTeam : teamB.has(rawAwayKey) ? awayTeam : null;
					if (!aSide || !bSide || aSide === bSide) {
						throw new Error(`Cannot reconcile Korisliiga box-score team names to official schedule sides for ${gameId}`);
					}
					homeTeam = aSide;
					awayTeam = bSide;
					const homeCanonicalId = korisliigaTeamRegistryById.get(String(fixture.team_a_public_id || ''))?.canonical_id;
					const awayCanonicalId = korisliigaTeamRegistryById.get(String(fixture.team_b_public_id || ''))?.canonical_id;
					if (!homeCanonicalId || !awayCanonicalId) {
						throw new Error(`Official schedule team IDs are missing from the Korisliiga registry for ${gameId}`);
					}
					korisliigaCanonicalTeamIdByName.set(normalizeScheduleTeamName(homeTeam.teamName), homeCanonicalId);
					korisliigaCanonicalTeamIdByName.set(normalizeScheduleTeamName(awayTeam.teamName), awayCanonicalId);
				}
			}

			// Skip unplayed/postponed/future games
			if (homeTeam.teamName === 'Unplayed' || !homeTeam.players || homeTeam.players.length === 0) {
				continue;
			}

			// Self-healing team name fallback: If both team names are identical or either is "Match" (case-insensitive),
			// resolve them to distinct names based on gameId slugs or fallbacks to prevent roster/team-merging.
			const isMatchOrIdentical = (
				String(homeTeam.teamName || '').toLowerCase() === 'match' ||
				String(awayTeam.teamName || '').toLowerCase() === 'match' ||
				String(homeTeam.teamName || '').toLowerCase() === String(awayTeam.teamName || '').toLowerCase()
			);

			if (isMatchOrIdentical) {
				const suffixRegex = /-[EUBLIGDVK_S_YNF]\d{4}_[A-Za-z0-9_-]+$/i;
				const parts = String(gameId || '').split('-vs-');
				let homeFallback = '';
				let awayFallback = '';

				if (parts.length === 2) {
					const awaySlug = parts[0];
					const homePart = parts[1];
					const homeSlug = homePart.replace(suffixRegex, '');

					const titleCase = (slug) => {
						return slug
							.split('-')
							.map(word => word.charAt(0).toUpperCase() + word.slice(1))
							.join(' ');
					};

					homeFallback = titleCase(homeSlug);
					awayFallback = titleCase(awaySlug);
				}

				if (!homeFallback || !awayFallback) {
					homeFallback = `${gameId}_HOME`;
					awayFallback = `${gameId}_AWAY`;
				}

				const lowerHome = String(homeTeam.teamName || '').toLowerCase();
				const lowerAway = String(awayTeam.teamName || '').toLowerCase();

				// If home team is "Match" or identical to away, heal it
				if (lowerHome === 'match' || lowerHome === lowerAway) {
					homeTeam.teamName = homeFallback;
					homeTeam.teamId = homeFallback.toUpperCase().substring(0, 4);
				}
				// If away team is "Match" or identical to home (after home might have changed), heal it
				if (lowerAway === 'match' || String(homeTeam.teamName || '').toLowerCase() === String(awayTeam.teamName || '').toLowerCase()) {
					awayTeam.teamName = awayFallback;
					awayTeam.teamId = awayFallback.toUpperCase().substring(0, 4);
				}
			}

			// Self-healing score fallback: If raw team scores are 0/missing but players have points (typical of old Eurocup/Euroleague extracts),
			// heal the team score by using the sum of player points.
			const calculatePlayerSum = (teamObj) => {
				const players = teamObj.players || [];
				return players.reduce((sum, p) => sum + Number(p.statistics?.pts ?? 0), 0);
			};

			if (!isNullableStatLeague) {
				const homePlayerSum = calculatePlayerSum(homeTeam);
				const awayPlayerSum = calculatePlayerSum(awayTeam);
				if (Number(homeTeam.score ?? 0) === 0 && homePlayerSum > 0) homeTeam.score = homePlayerSum;
				if (Number(awayTeam.score ?? 0) === 0 && awayPlayerSum > 0) awayTeam.score = awayPlayerSum;
			}

			// Define competition details and type
			const compNames = {
				euroleague: 'EuroLeague',
				eurocup: 'EuroCup',
				bcl: 'Basketball Champions League',
				acb: 'Liga ACB',
				bsl: 'Basketbol Süper Ligi',
				bbl: 'Basketball Bundesliga',
				lnb: 'LNB Pro A',
				lba: 'Lega Basket Serie A',
				aba: 'ABA League',
				vtb: 'VTB United League',
				gbl: 'Greek Basketball League',
				israel: 'Israeli Basketball Super League',
				bnxt: 'BNXT League',
				korisliiga: 'Korisliiga'
			};
			const compName = compNames[competitionId] || competitionId.toUpperCase();
			const compType = ['euroleague', 'eurocup', 'bcl'].includes(competitionId) ? 'continental' : 'domestic';

			competitionsMap.set(competitionId, {
				id: competitionId,
				name: compName,
				type: compType
			});

			// Resolve team entities
			const homeCode = String(homeTeam.teamId || '').trim().toUpperCase();
			const awayCode = String(awayTeam.teamId || '').trim().toUpperCase();
			const homeKey = `${String(competitionId).toLowerCase()}|${homeCode}`;
			const awayKey = `${String(competitionId).toLowerCase()}|${awayCode}`;
			const isKorisliiga = String(competitionId || '').toLowerCase() === 'korisliiga';
			const resolvedHomeId = (isKorisliiga ? korisliigaCanonicalTeamIdByName.get(normalizeScheduleTeamName(homeTeam.teamName)) : null)
				|| (homeCode && teamIdsByCompetitionAndCode.get(homeKey)) || resolver.resolveTeam(homeTeam.teamName);
			const resolvedAwayId = (isKorisliiga ? korisliigaCanonicalTeamIdByName.get(normalizeScheduleTeamName(awayTeam.teamName)) : null)
				|| (awayCode && teamIdsByCompetitionAndCode.get(awayKey)) || resolver.resolveTeam(awayTeam.teamName);
			if (homeCode && !teamIdsByCompetitionAndCode.has(homeKey)) teamIdsByCompetitionAndCode.set(homeKey, resolvedHomeId);
			if (awayCode && !teamIdsByCompetitionAndCode.has(awayKey)) teamIdsByCompetitionAndCode.set(awayKey, resolvedAwayId);

			// Populate Teams & Team Aliases Maps
			teamsMap.set(resolvedHomeId, {
				id: resolvedHomeId,
				canonical_name: korisliigaTeamRegistryByCanonicalId.get(resolvedHomeId)?.canonical_name || homeTeam.teamName,
				country_code: 'EUR',
				primary_domestic_league_id: null,
				abbreviation: korisliigaTeamRegistryByCanonicalId.get(resolvedHomeId)?.code3_en || homeCode || null,
			});
			teamAliasesMap.set(homeTeam.teamName.toUpperCase(), {
				alias: homeTeam.teamName,
				team_id: resolvedHomeId
			});

			teamsMap.set(resolvedAwayId, {
				id: resolvedAwayId,
				canonical_name: korisliigaTeamRegistryByCanonicalId.get(resolvedAwayId)?.canonical_name || awayTeam.teamName,
				country_code: 'EUR',
				primary_domestic_league_id: null,
				abbreviation: korisliigaTeamRegistryByCanonicalId.get(resolvedAwayId)?.code3_en || awayCode || null,
			});
			teamAliasesMap.set(awayTeam.teamName.toUpperCase(), {
				alias: awayTeam.teamName,
				team_id: resolvedAwayId
			});

			// Populate Game Map
			gamesMap.set(gameId, {
				id: gameId,
				competition_id: competitionId,
				season_id: String(seasonId),
				game_date: gameDate,
				home_team_id: resolvedHomeId,
				away_team_id: resolvedAwayId,
				home_score: homeTeam.score,
				away_score: awayTeam.score,
				// A box score proves that a result snapshot exists, but does not prove
				// whether its lifecycle is final, live, or corrected. Schedule ingestion
				// supplies that independent lifecycle evidence when available.
				game_state: 'unknown'
			});

			// Helper to process team boxscore
			const processTeam = (teamObj, resolvedTeamId, opponentId, isHome) => {
				// BNXT and Korisliiga counts are nullable at the provider boundary; never let a partial roster sum look complete.
				const teamName = teamObj.teamName;
				const canonicalTeam = korisliigaTeamRegistryByCanonicalId.get(resolvedTeamId);
				const outputTeamAbbreviation = canonicalTeam?.code3_en || canonicalTeam?.code3_fi || String(teamObj.teamId || resolvedTeamId).toUpperCase().substring(0, 4);
				const players = teamObj.players || [];

				const teamPts = isNullableStatLeague ? BaseNormalizer.toNullableNumber(teamObj.score) : Number(teamObj.score ?? 0);
				const teamStatFields = ['fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf'];
				const teamStatValues = Object.fromEntries(teamStatFields.map(field => [field, []]));
				const playerPointValues = [];
				const playerMinuteValues = [];
				const readStat = value => isNullableStatLeague ? BaseNormalizer.toNullableNumber(value) : Number(value ?? 0);

				for (const p of players) {
					// EuroLeague/EuroCup PBP refers to the official P… player IDs. Preserve
					// that provider identity on box rows so events and lineups join exactly;
					// retain deterministic name slugs only when the source omitted an ID.
					const providerPlayerId = String(p.playerId || '').trim();
					const resolvedPlayerId = ['euroleague', 'eurocup'].includes(String(competitionId || '').toLowerCase())
						&& providerPlayerId
						? providerPlayerId
						: resolver.resolvePlayer(p.playerName);
					const normalizedPlayerName = BaseNormalizer.normalizeName(p.playerName);

					playersMap.set(resolvedPlayerId, {
						id: resolvedPlayerId,
						canonical_name: p.playerName,
						normalized_name: normalizedPlayerName
					});

					const stats = p.statistics || {};
					const pts = readStat(stats.pts);
					playerPointValues.push(pts);
					const fgm = readStat(stats.fgm);
					const fga = readStat(stats.fga);
					const fg3m = readStat(stats.fg3m);
					const fg3a = readStat(stats.fg3a);
					const ftm = readStat(stats.ftm);
					const fta = readStat(stats.fta);
					const oreb = readStat(stats.oreb);
					const dreb = readStat(stats.dreb);
					const rawReb = readStat(stats.reb);
					const reb = isNullableStatLeague
						? (rawReb ?? (oreb === null || dreb === null ? null : oreb + dreb))
						: Number(stats.reb ?? (oreb + dreb));
					const ast = readStat(stats.ast);
					const stl = readStat(stats.stl);
					const blk = readStat(stats.blk);
					const tov = readStat(stats.tov);
					const pf = readStat(stats.pf);
					const minutesFloat = BaseNormalizer.parseMinutesToFloat(stats.min);
					playerMinuteValues.push(minutesFloat);

					for (const [field, value] of Object.entries({ fgm, fga, fg3m, fg3a, ftm, fta, oreb, dreb, reb, ast, stl, blk, tov, pf })) {
						teamStatValues[field].push(value);
					}

					allPlayers.push({
						game_id: gameId,
						player_id: resolvedPlayerId,
						player_name: BaseNormalizer.cleanString(p.playerName),
						normalized_name: normalizedPlayerName,
						team_id: resolvedTeamId,
						team_abbreviation: outputTeamAbbreviation,
						team_city: 'Europe',
						start_position: '',
						comment: '',
						min: isNullableStatLeague && (stats.min === null || stats.min === undefined || String(stats.min).trim() === '')
							? null
							: String(minutesFloat),
						fgm,
						fga,
						fg_pct: isNullableStatLeague ? BaseNormalizer.calculateNullableRate(fgm, fga, 4) : (fga > 0 ? Number((fgm / fga).toFixed(4)) : 0.0),
						fg3m,
						fg3a,
						fg3_pct: isNullableStatLeague ? BaseNormalizer.calculateNullableRate(fg3m, fg3a, 4) : (fg3a > 0 ? Number((fg3m / fg3a).toFixed(4)) : 0.0),
						ftm,
						fta,
						ft_pct: isNullableStatLeague ? BaseNormalizer.calculateNullableRate(ftm, fta, 4) : (fta > 0 ? Number((ftm / fta).toFixed(4)) : 0.0),
						oreb,
						dreb,
						reb,
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: readStat(stats.plus_minus),
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						game_score: BaseNormalizer.calculateGameScore(
							pts, fgm, fga, fta, ftm, oreb, dreb, stl, ast, blk, pf, tov
						),
						season: String(year),
						league: competitionId,
						synced: 0
					});
				}

				const sumPlayerPts = isNullableStatLeague
					? BaseNormalizer.sumNullableNumbers(playerPointValues)
					: playerPointValues.reduce((sum, value) => sum + value, 0);
				const pointsVariance = isNullableStatLeague && (teamPts === null || sumPlayerPts === null)
					? null
					: teamPts - sumPlayerPts;
				if (pointsVariance !== null && teamPts > 0 && pointsVariance !== 0) {
					const resolvedPlayerId = `${resolvedTeamId}_team`;
					const teamPlayerName = 'Team/Bench';
					const normalizedPlayerName = 'team bench';

					playersMap.set(resolvedPlayerId, {
						id: resolvedPlayerId,
						canonical_name: teamPlayerName,
						normalized_name: normalizedPlayerName
					});

					allPlayers.push({
						game_id: gameId,
						player_id: resolvedPlayerId,
						player_name: teamPlayerName,
						normalized_name: normalizedPlayerName,
						team_id: resolvedTeamId,
						team_abbreviation: String(teamObj.teamId || resolvedTeamId).toUpperCase().substring(0, 4),
						team_city: 'Europe',
						start_position: '',
						comment: 'Team/Bench stats variance adjustment',
						min: isNullableStatLeague ? null : '0.0',
						fgm: isNullableStatLeague ? null : 0,
						fga: isNullableStatLeague ? null : 0,
						fg_pct: isNullableStatLeague ? null : 0.0,
						fg3m: isNullableStatLeague ? null : 0,
						fg3a: isNullableStatLeague ? null : 0,
						fg3_pct: isNullableStatLeague ? null : 0.0,
						ftm: isNullableStatLeague ? null : 0,
						fta: isNullableStatLeague ? null : 0,
						ft_pct: isNullableStatLeague ? null : 0.0,
						oreb: isNullableStatLeague ? null : 0,
						dreb: isNullableStatLeague ? null : 0,
						reb: isNullableStatLeague ? null : 0,
						ast: isNullableStatLeague ? null : 0,
						stl: isNullableStatLeague ? null : 0,
						blk: isNullableStatLeague ? null : 0,
						tov: isNullableStatLeague ? null : 0,
						pf: isNullableStatLeague ? null : 0,
						pts: pointsVariance,
						plus_minus: isNullableStatLeague ? null : 0.0,
						ts_pct: isNullableStatLeague ? null : 0.0,
						efg_pct: isNullableStatLeague ? null : 0.0,
						game_score: isNullableStatLeague ? null : pointsVariance,
						season: String(year),
						league: competitionId,
						synced: 0
					});
				}

				// If team stats are present in the raw data, use them, otherwise use aggregates
				const rawTStats = teamObj.statistics || {};
				const teamAggregate = field => isNullableStatLeague
					? BaseNormalizer.sumNullableNumbers(teamStatValues[field])
					: teamStatValues[field].reduce((sum, value) => sum + value, 0);
				const finalStat = field => isNullableStatLeague
					? (BaseNormalizer.toNullableNumber(rawTStats[field]) ?? teamAggregate(field))
					: Number(rawTStats[field] ?? teamAggregate(field));
				const finalFgm = finalStat('fgm');
				const finalFga = finalStat('fga');
				const finalFg3m = finalStat('fg3m');
				const finalFg3a = finalStat('fg3a');
				const finalFtm = finalStat('ftm');
				const finalFta = finalStat('fta');
				const finalOreb = finalStat('oreb');
				const finalDreb = finalStat('dreb');
				const finalReb = finalStat('reb');
				const finalAst = finalStat('ast');
				const finalStl = finalStat('stl');
				const finalBlk = finalStat('blk');
				const finalTov = finalStat('tov');
				const finalPf = finalStat('pf');

				// The provider has no team duration field, so the lineup's minutes are the only
				// record of extra periods. A nullable-stat league can report a null player minute;
				// those parse to 0 and can only under-count the roster, never inflate it.
				const teamPlayerMinutes = playerMinuteValues.reduce((sum, value) => sum + value, 0);
				const gameMinutes = resolveTeamGameMinutes(REGULATION_TEAM_MINUTES, teamPlayerMinutes);

				allTeams.push({
					game_id: gameId,
					team_id: resolvedTeamId,
					team_name: BaseNormalizer.cleanString(teamName),
					team_abbreviation: outputTeamAbbreviation,
					team_city: 'Europe',
					min: formatTeamMinutes(gameMinutes.minutes),
					fgm: finalFgm,
					fga: finalFga,
					fg_pct: isNullableStatLeague ? BaseNormalizer.calculateNullableRate(finalFgm, finalFga, 4) : (finalFga > 0 ? Number((finalFgm / finalFga).toFixed(4)) : 0.0),
					fg3m: finalFg3m,
					fg3a: finalFg3a,
					fg3_pct: isNullableStatLeague ? BaseNormalizer.calculateNullableRate(finalFg3m, finalFg3a, 4) : (finalFg3a > 0 ? Number((finalFg3m / finalFg3a).toFixed(4)) : 0.0),
					ftm: finalFtm,
					fta: finalFta,
					ft_pct: isNullableStatLeague ? BaseNormalizer.calculateNullableRate(finalFtm, finalFta, 4) : (finalFta > 0 ? Number((finalFtm / finalFta).toFixed(4)) : 0.0),
					oreb: finalOreb,
					dreb: finalDreb,
					reb: finalReb,
					ast: finalAst,
					stl: finalStl,
					blk: finalBlk,
					tov: finalTov,
					pf: finalPf,
					pts: teamPts,
					plus_minus: isNullableStatLeague
						? (teamPts === null || BaseNormalizer.toNullableNumber(isHome ? awayTeam.score : homeTeam.score) === null
							? null
							: teamPts - BaseNormalizer.toNullableNumber(isHome ? awayTeam.score : homeTeam.score))
						: Number(isHome ? (teamPts - awayTeam.score) : (teamPts - homeTeam.score)),
					ts_pct: BaseNormalizer.calculateTSPct(teamPts, finalFga, finalFta),
					efg_pct: BaseNormalizer.calculateEFGPct(finalFgm, finalFg3m, finalFga),
					season: String(year),
					league: competitionId,
					synced: 0
				});
			};

			processTeam(homeTeam, resolvedHomeId, resolvedAwayId, true);
			processTeam(awayTeam, resolvedAwayId, resolvedHomeId, false);

		} catch (error) {
			console.error(`❌ Failed to transform Europe file ${filePath}:`, error);
			throw error;
		}
	}

	// Official league schedules are merged after box-score rows so every
	// competition gets schedule-only fixtures without sharing its team/game data.
	// Club codes preserve identity through sponsor/name changes within a league.
	const competitionByProviderCode = { E: 'euroleague', U: 'eurocup', B: 'bcl', N: 'bnxt' };
	const providerCodeByCompetition = { euroleague: 'E', eurocup: 'U', bcl: 'B', bnxt: 'N', korisliiga: 'F' };
	const competitionNames = { euroleague: 'EuroLeague', eurocup: 'EuroCup', bcl: 'Basketball Champions League', bnxt: 'BNXT League', korisliiga: 'Korisliiga' };
	// Latest confirmed calendar date per competition is used only to discard stale
	// Korisliiga playoff placeholders that carry no result and precede a later final.
	const latestFinalDateByCompetition = new Map();
	for (const schedule of schedules) {
		const scheduleCompetition = String(schedule?.competitionId || '').toLowerCase();
		const scheduleRows = Array.isArray(schedule?.games) ? schedule.games
			: Array.isArray(schedule?.data) ? schedule.data : Array.isArray(schedule) ? schedule : [];
		for (const fixture of scheduleRows) {
			const competitionId = scheduleCompetition || String(fixture?.competitionId || '').toLowerCase();
			if (competitionId !== 'korisliiga') continue;
			const localDate = String(fixture?.localDate || fixture?.date || (competitionId === 'korisliiga' ? helsinkiLocalDate(fixture?.time) : '')).trim();
			const fixtureDate = localDate ? localDate.slice(0, 10) : '';
			if (!fixtureDate) continue;
			const status = String(fixture?.gameStatus || fixture?.status || '').toLowerCase();
			const hasScores = fixture?.score_a !== null && fixture?.score_a !== undefined && fixture?.score_b !== null && fixture?.score_b !== undefined;
			const resolved = ['result', 'final', 'completed', 'confirmed'].includes(status) || hasScores;
			if (!resolved) continue;
			const previousLatest = latestFinalDateByCompetition.get(competitionId) || '';
			if (fixtureDate > previousLatest) latestFinalDateByCompetition.set(competitionId, fixtureDate);
		}
	}
	// Provider team IDs outlive sponsor/display-name changes. First bind each
	// schedule source ID to a stable identity from any matching box score, then
	// use that binding for schedule-only games regardless of source ordering.
	const teamIdsByCompetitionAndSourceId = new Map();
	for (const schedule of schedules) {
		const competitionId = String(schedule?.competitionId || '').toLowerCase();
		if (!competitionId || (requestedCompetitions && !requestedCompetitions.has(competitionId))) continue;
		const scheduleRows = Array.isArray(schedule?.games) ? schedule.games : Array.isArray(schedule?.data) ? schedule.data : Array.isArray(schedule) ? schedule : [];
		for (const fixture of scheduleRows) {
			const gameId = competitionId === 'korisliiga'
				? `F${fixture?.season || schedule?.season || year}_${fixture?.game_public_id || fixture?.identifier || fixture?.gameId || ''}`
				: String(fixture?.identifier || fixture?.gameId || (competitionId === 'bnxt' && fixture?.external_id != null ? `N${fixture?.season || schedule?.season || year}_${fixture.external_id}` : '')).trim();
			const previous = gamesMap.get(gameId);
			if (!previous) continue;
			const sourceSideIds = competitionId === 'korisliiga'
				? [[fixture?.team_a_public_id, previous.home_team_id], [fixture?.team_b_public_id, previous.away_team_id]]
				: [[fixture?.home_team_id, previous.home_team_id], [fixture?.away_team_id, previous.away_team_id]];
			for (const [sourceId, teamId] of sourceSideIds) {
				if (sourceId != null && teamId) teamIdsByCompetitionAndSourceId.set(`${competitionId}|${sourceId}`, teamId);
			}
		}
	}
	for (const schedule of schedules) {
		const scheduleCompetition = String(schedule?.competitionId || '').toLowerCase();
		const scheduleRows = Array.isArray(schedule?.games) ? schedule.games
			: Array.isArray(schedule?.data) ? schedule.data : Array.isArray(schedule) ? schedule : [];
		for (const fixture of scheduleRows) {
			const fixtureCode = String(fixture?.season?.competitionCode || fixture?.competitionCode || fixture?.identifier || '').toUpperCase().match(/^[EUBN]/)?.[0] || '';
			const competitionId = scheduleCompetition || competitionByProviderCode[fixtureCode];
			if (!competitionId || (requestedCompetitions && !requestedCompetitions.has(competitionId))) continue;
			const providerCode = providerCodeByCompetition[competitionId];
			if (!providerCode) continue;
			const seasonId = String(fixture?.season?.year || schedule?.season || year);
			const gameId = competitionId === 'korisliiga'
				? `F${seasonId}_${fixture?.game_public_id || fixture?.identifier || fixture?.gameId || ''}`
				: String(fixture?.identifier || fixture?.gameId || (competitionId === 'bnxt' && fixture?.external_id != null ? `${providerCode}${seasonId}_${fixture.external_id}` : '')).trim();
			if (!gameId || (competitionId !== 'korisliiga' && !gameId.startsWith(`${providerCode}${seasonId}_`))) continue;
			const homeClub = competitionId === 'korisliiga' ? {} : fixture?.local?.club || fixture?.homeTeam || {};
			const awayClub = competitionId === 'korisliiga' ? {} : fixture?.road?.club || fixture?.awayTeam || {};
			const homeRegistryTeam = competitionId === 'korisliiga' ? korisliigaTeamRegistryById.get(String(fixture?.team_a_public_id || '')) : null;
			const awayRegistryTeam = competitionId === 'korisliiga' ? korisliigaTeamRegistryById.get(String(fixture?.team_b_public_id || '')) : null;
			const homeName = String(competitionId === 'korisliiga'
				? homeRegistryTeam?.name_en || homeRegistryTeam?.name_fi || fixture?.team_a_name_en || fixture?.team_a_name_fi
				: homeClub?.name || homeClub?.abbreviatedName || fixture?.home_team || '').trim();
			const awayName = String(competitionId === 'korisliiga'
				? awayRegistryTeam?.name_en || awayRegistryTeam?.name_fi || fixture?.team_b_name_en || fixture?.team_b_name_fi
				: awayClub?.name || awayClub?.abbreviatedName || fixture?.away_team || '').trim();
			if (!homeName || !awayName) continue;
			const homeCode = String(competitionId === 'korisliiga' ? homeRegistryTeam?.code3_en || homeRegistryTeam?.code3_fi || '' : homeClub?.code || homeClub?.tvCode || '').trim().toUpperCase();
			const awayCode = String(competitionId === 'korisliiga' ? awayRegistryTeam?.code3_en || awayRegistryTeam?.code3_fi || '' : awayClub?.code || awayClub?.tvCode || '').trim().toUpperCase();
			// Prefer IDs from a matching box-score row; this preserves the source's
			// abbreviated identity even when the schedule uses a different display name.
			const previous = gamesMap.get(gameId) || {};
			const homeSourceId = competitionId === 'korisliiga' ? fixture?.team_a_public_id : fixture?.home_team_id;
			const awaySourceId = competitionId === 'korisliiga' ? fixture?.team_b_public_id : fixture?.away_team_id;
			const homeId = competitionId === 'korisliiga'
				? homeRegistryTeam?.canonical_id || previous.home_team_id || resolver.resolveTeam(homeName)
				: previous.home_team_id || teamIdsByCompetitionAndSourceId.get(`${competitionId}|${homeSourceId}`) || teamIdsByCompetitionAndCode.get(`${competitionId}|${homeCode}`) || resolver.resolveTeam(homeName);
			const awayId = competitionId === 'korisliiga'
				? awayRegistryTeam?.canonical_id || previous.away_team_id || resolver.resolveTeam(awayName)
				: previous.away_team_id || teamIdsByCompetitionAndSourceId.get(`${competitionId}|${awaySourceId}`) || teamIdsByCompetitionAndCode.get(`${competitionId}|${awayCode}`) || resolver.resolveTeam(awayName);
			for (const [id, name, code] of [[homeId, homeName, homeCode], [awayId, awayName, awayCode]]) {
				const existing = teamsMap.get(id) || {};
				teamsMap.set(id, {
					...existing,
					id, canonical_name: existing.canonical_name || name, country_code: 'EUR', primary_domestic_league_id: null,
					abbreviation: code || existing.abbreviation || null,
				});
				teamAliasesMap.set(name.toUpperCase(), { alias: name, team_id: id });
				if (code) teamAliasesMap.set(code.toUpperCase(), { alias: code, team_id: id });
			}
			const localDate = String(fixture?.localDate || fixture?.date || (competitionId === 'korisliiga' ? helsinkiLocalDate(fixture?.time) : '')).trim();
			const gameDate = localDate ? localDate.slice(0, 10) : previous.game_date || null;
			// A schedule row without a date or start time is not a usable fixture yet.
			// Keep it in the immutable raw source snapshot and pick it up on refresh
			// once basket.fi publishes complete scheduling data.
			if (competitionId === 'korisliiga' && !gameDate) continue;
			const portalTimestamp = Number(fixture?.played_at_ts);
			const utcDate = String(fixture?.utcDate || (Number.isFinite(portalTimestamp) && portalTimestamp > 0 ? new Date(portalTimestamp).toISOString() : competitionId === 'korisliiga' ? fixture?.time : '')).trim();
			const status = String(fixture?.gameStatus || fixture?.status || '').toLowerCase();
			const hasOfficialScores = fixture?.score_a !== null && fixture?.score_a !== undefined && fixture?.score_b !== null && fixture?.score_b !== undefined;
			const latestFinalDate = latestFinalDateByCompetition.get(competitionId) || '';
			// A past scheduled playoff placeholder without a score or box score is not a game.
			if (competitionId === 'korisliiga' && status === 'scheduled' && !hasOfficialScores
				&& !previous?.id && latestFinalDate && gameDate && gameDate < latestFinalDate) continue;
			const homeScoreRaw = competitionId === 'korisliiga' ? fixture?.score_a : undefined;
			const awayScoreRaw = competitionId === 'korisliiga' ? fixture?.score_b : undefined;
			const hasMatchingBoxScore = hasOfficialScores && previous.home_score !== null && previous.home_score !== undefined
				&& previous.away_score !== null && previous.away_score !== undefined
				&& Number(previous.home_score) === Number(homeScoreRaw)
				&& Number(previous.away_score) === Number(awayScoreRaw);
			const hasForfeitScore = ['korisliiga', 'bnxt'].includes(competitionId)
				&& ((Number(homeScoreRaw) === 0 && Number(awayScoreRaw) === 40)
					|| (Number(homeScoreRaw) === 40 && Number(awayScoreRaw) === 0));
			const isKorisliigaForfeit = ['korisliiga', 'bnxt'].includes(competitionId) && hasOfficialScores && !hasMatchingBoxScore
				&& hasForfeitScore && Boolean(gameDate);
			const isFinal = fixture?.played === true || ['result', 'final', 'completed'].includes(status) ||
				(competitionId === 'korisliiga' && hasOfficialScores && (
					status === 'confirmed'
					|| (gameDate && verifiedFinalGameIds.has(gameId))
					|| hasMatchingBoxScore
				));
			const isPostponed = status.includes('postpon');
			const isCancelled = status.includes('cancel');
			const isLive = status === 'live' || status.includes('progress');
			const eventName = String(fixture?.competition || fixture?.event_name || '').trim() || null;
			const isSpecialEvent = Boolean(eventName && /supercup|cup/i.test(eventName));
			const eventType = isSpecialEvent ? 'special_event' : eventName && /playoff/i.test(eventName) ? 'playoff_game' : 'league_game';
			competitionsMap.set(competitionId, { id: competitionId, name: competitionNames[competitionId] || competitionId.toUpperCase(), type: ['euroleague', 'eurocup', 'bcl'].includes(competitionId) ? 'continental' : 'domestic' });
			const score = (value) => (isFinal || isKorisliigaForfeit) && value !== null && value !== undefined && Number.isFinite(Number(value)) ? Number(value) : null;
			const homeScoreValue = competitionId === 'korisliiga' ? fixture?.score_a : fixture?.local?.score ?? fixture?.homeTeam?.score ?? fixture?.home_score;
			const awayScoreValue = competitionId === 'korisliiga' ? fixture?.score_b : fixture?.road?.score ?? fixture?.awayTeam?.score ?? fixture?.away_score;
			const hasBoxScoreResult = previous.home_score !== null && previous.home_score !== undefined &&
				previous.away_score !== null && previous.away_score !== undefined &&
				(Number(previous.home_score) !== 0 || Number(previous.away_score) !== 0);
			const hasEmptyBnxtScheduleScore = competitionId === 'bnxt' && Number(homeScoreValue) === 0 && Number(awayScoreValue) === 0;
			// BNXT portal schedule entries can be marked completed while retaining a 0–0
			// placeholder. A matching official box score is the reliable result source.
			const useBoxScoreResult = hasEmptyBnxtScheduleScore && hasBoxScoreResult;
			gamesMap.set(gameId, {
				...previous,
				id: gameId,
				competition_id: competitionId,
				season_id: seasonId,
				game_date: gameDate,
				home_team_id: homeId,
				away_team_id: awayId,
				home_score: useBoxScoreResult ? Number(previous.home_score) : score(homeScoreValue) ?? previous.home_score ?? null,
				away_score: useBoxScoreResult ? Number(previous.away_score) : score(awayScoreValue) ?? previous.away_score ?? null,
				event_type: eventType,
				event_name: eventName,
				is_special_event: isSpecialEvent ? 1 : 0,
				game_state: isKorisliigaForfeit ? 'forfeit' : isFinal ? 'final' : isCancelled ? 'cancelled' : isPostponed ? 'postponed' : isLive ? 'live' : 'scheduled',
				scheduled_start: /^\d{4}-\d{2}-\d{2}T/.test(utcDate) ? utcDate : previous.scheduled_start || null,
			});
		}
	}

	return {
		players: allPlayers,
		teams: allTeams,
		europe_competitions: Array.from(competitionsMap.values()),
		europe_teams: Array.from(teamsMap.values()),
		europe_team_aliases: Array.from(teamAliasesMap.values()),
		europe_players: Array.from(playersMap.values()),
		europe_games: Array.from(gamesMap.values())
	};
}
