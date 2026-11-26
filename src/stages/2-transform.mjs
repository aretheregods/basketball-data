import fs from 'fs/promises';
import path from 'path';
import { BaseNormalizer } from '#utils';
import { transformEurope } from '../scrapers/europe/europe_transform.mjs';
import { transformBLeague } from '../scrapers/bleague/bleague_transform.mjs';
import { transformCBA } from '../scrapers/cba/cba_transform.mjs';
import { getEuropeGamePrefix } from '../scrapers/europe/europe.mjs';
import { EUROPE_LEAGUE_REGISTRY, resolveLeagueForCompetition } from '../db/europe_league_registry.mjs';

/**
 * @description Map helper to convert a Stats API result set (headers + rowSet) to objects.
 * @param {Object} resultSet - The result set object with headers and rowSet
 * @returns {Record<string, any>[]} - Array of mapped objects
 */
function mapResultSet(resultSet) {
	if (!resultSet || !Array.isArray(resultSet.headers) || !Array.isArray(resultSet.rowSet)) {
		return [];
	}
	const headers = resultSet.headers;
	return resultSet.rowSet.map(row => {
		/** @type {Record<string, any>} */
		const obj = {};
		row.forEach((value, index) => {
			obj[headers[index]] = value;
		});
		return obj;
	});
}

/**
 * @description Runs the transformation stage: loops through local raw JSON files,
 * cleans strings, calculates advanced basketball metrics (TS%, eFG%, Game Score),
 * and structures the data into flat database-ready records.
 * Saves the transformed data as cached JSON and returns the collections.
 *
 * @param {string} league - The lowercase league identifier (e.g., 'wnba')
 * @param {string|number} year - The season year (e.g., '2023')
 * @param {{boxscoreType?: string, type?: string, competitions?: string, competition?: string, outputDirectory?: string, schedule?: Record<string, any>}} [options] - Transform mode, competition filters, schedule source, and optional isolated output root.
 * @returns {Promise<{ players: Record<string, any>[], teams: Record<string, any>[] }>} - The transformed collections
 * @throws {Error} - If reading files or transformation fails
 */
export async function transformStage(league, year, options = {}) {
	const isPbp = options.boxscoreType === 'pbp' || options.type === 'pbp';
	const requestedComps = (options.competitions || options.competition || 'all').toLowerCase();
	const outputDirectory = options.outputDirectory || path.resolve('data/transformed');
	console.log(`⚙️ Starting Stage 2 [TRANSFORM] for ${league.toUpperCase()} - ${year}${isPbp ? ' (PBP)' : ''}`);

	let rawDir = path.resolve('data/raw', league, String(year));

	if (isPbp) {
		const jsonFilesMap = [];
		if (league.toLowerCase().startsWith('europe')) {
			let subFolders = [...new Set(Object.values(EUROPE_LEAGUE_REGISTRY).flatMap(config => config.competitions))]
				.map(comp => ({ adriatic: 'aba', winner_league: 'israel', isl: 'israel', fec: 'fiba_europe_cup', feba: 'fiba_europe_cup' }[comp] || comp));
			subFolders = [...new Set(subFolders)];

			if (requestedComps && requestedComps !== 'all') {
				const compList = requestedComps.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
				if (compList.length > 0) {
					const selectedFolders = compList.map(comp => {
						const leagueId = resolveLeagueForCompetition(comp);
						const config = EUROPE_LEAGUE_REGISTRY[leagueId];
						return config ? config.competitions.map(id => ({ adriatic: 'aba', winner_league: 'israel', isl: 'israel', fec: 'fiba_europe_cup', feba: 'fiba_europe_cup' }[id] || id)) : [comp];
					}).flat();
					subFolders = subFolders.filter(sf => selectedFolders.includes(sf));
				}
			}

			const expectedPbpPrefix = {
				euroleague: 'E', eurocup: 'U', bcl: 'B', acb: 'A', lnb: 'L', lba: 'I',
				gbl: 'G', bbl: 'D', lkl: 'K', aba: 'V', bnxt: 'N', korisliiga: 'F',
			};
			let misplacedFiles = 0;
			for (const sf of subFolders) {
				const sfDir = path.resolve('data/raw', league.includes('_test') ? league : 'europe', 'pbp', sf, String(year));
				try {
					const sfFiles = await fs.readdir(sfDir);
					for (const f of sfFiles.filter(file => file.endsWith('.json'))) {
						const expectedPrefix = expectedPbpPrefix[sf];
						if (expectedPrefix && getEuropeGamePrefix(f) !== expectedPrefix) {
							misplacedFiles++;
							continue;
						}
						jsonFilesMap.push({ dir: sfDir, fileName: f });
					}
				} catch (e) {
					// Subfolder doesn't exist
				}
			}
			if (misplacedFiles > 0) {
				console.warn(`⚠️ Ignored ${misplacedFiles} play-by-play files whose competition prefix does not match their archive folder.`);
			}
		} else {
			const dir = path.resolve('data/raw', league, 'pbp', String(year));
			try {
				const files = await fs.readdir(dir);
				for (const f of files.filter(file => file.endsWith('.json'))) {
					jsonFilesMap.push({ dir, fileName: f });
				}
			} catch (e) {
				// Directory doesn't exist
			}
		}

		if (jsonFilesMap.length === 0) {
			console.warn(`⚠️ Raw PBP data directory does not exist or contains no JSON files.`);
			console.warn(`💡 Hint: Ensure you have executed Stage 1 [EXTRACT] first (e.g., node run.js --league=${league} --years=${year} --type=pbp --step=extract,transform,load)`);
			return { events: [], stints: [] };
		} else {
			console.log(`📂 Found ${jsonFilesMap.length} raw PBP JSON files to transform.`);
		}

		const allEvents = [];
		const allStints = [];

		let transformFn;
		if (league.toLowerCase().startsWith('wnba')) {
			const { transformWnbaPbp } = await import('../scrapers/wnba/pbp/WnbaPbpTransformer.mjs');
			transformFn = (gameId, rawData) => transformWnbaPbp(gameId, rawData, `WNBA${year}`);
		} else if (league.toLowerCase().startsWith('nba')) {
			const { transformNbaPbp } = await import('../scrapers/nba/pbp/NbaPbpTransformer.mjs');
			transformFn = (gameId, rawData) => transformNbaPbp(gameId, rawData, `NBA${year}`);
		} else if (league.toLowerCase().startsWith('nbl')) {
			const { transformNblPbp } = await import('../scrapers/nbl/pbp/NblPbpTransformer.mjs');
			transformFn = (gameId, rawData) => transformNblPbp(gameId, rawData, `NBL${year}`);
		} else if (league.toLowerCase().startsWith('bleague')) {
			const { transformBLeaguePbp } = await import('../scrapers/bleague/pbp/BLeaguePbpTransformer.mjs');
			transformFn = (gameId, rawData) => transformBLeaguePbp(gameId, rawData, `BLEAGUE${year}`);
		} else if (league.toLowerCase().startsWith('cba')) {
			const { transformCbaPbp } = await import('../scrapers/cba/pbp/CbaPbpTransformer.mjs');
			transformFn = (gameId, rawData) => transformCbaPbp(gameId, rawData, rawData?.competitionId === 'cba_club_cup' ? 'cba_club_cup' : `CBA${year}`);
		} else if (league.toLowerCase().startsWith('europe')) {
			const { transformEuroleaguePbp } = await import('../scrapers/europe/pbp/EuroleaguePbpTransformer.mjs');
			const { transformAcbPbp } = await import('../scrapers/europe/pbp/AcbPbpTransformer.mjs');
			const { transformLnbPbp } = await import('../scrapers/europe/pbp/LnbPbpTransformer.mjs');
			const { transformLbaPbp } = await import('../scrapers/europe/pbp/LbaPbpTransformer.mjs');
			const { transformGblPbp } = await import('../scrapers/europe/pbp/GblPbpTransformer.mjs');
			const { transformBblPbp } = await import('../scrapers/europe/pbp/BblPbpTransformer.mjs');
			const { transformLklPbp } = await import('../scrapers/europe/pbp/LklPbpTransformer.mjs');
			const { transformAbaPbp } = await import('../scrapers/europe/pbp/AbaPbpTransformer.mjs');
			const { transformBnxtPbp } = await import('../scrapers/europe/pbp/BnxtPbpTransformer.mjs');
			const { transformKorisliigaPbp } = await import('../scrapers/europe/pbp/KorisliigaPbpTransformer.mjs');

			const requestedCompetitionIds = requestedComps.split(',').map(value => value.trim());
			transformFn = (gameId, rawData) => {
				const clean = String(gameId || '').trim();
				const prefixComp = ({ E: 'euroleague', U: 'eurocup', B: 'bcl', A: 'acb', L: 'lnb', I: 'lba', G: 'gbl', D: 'bbl', K: 'lkl', V: 'aba', N: 'bnxt', F: 'korisliiga' })[getEuropeGamePrefix(clean)] || '';
				const compId = rawData && rawData.competitionId ? String(rawData.competitionId).toLowerCase() : prefixComp || requestedCompetitionIds.find(comp => comp && comp !== 'all') || '';
				const prefix = getEuropeGamePrefix(clean);

				if (prefix === 'A' || clean.includes('_acb_') || compId.includes('acb')) {
					return transformAcbPbp(gameId, rawData);
				}
				if (prefix === 'L' || clean.includes('_lnb_') || compId.includes('lnb')) {
					return transformLnbPbp(gameId, rawData);
				}
				if (prefix === 'I' || clean.includes('_lba_') || compId.includes('lba')) {
					return transformLbaPbp(gameId, rawData);
				}
				if (prefix === 'G' || clean.includes('_gbl_') || compId.includes('gbl')) {
					return transformGblPbp(gameId, rawData);
				}
				if (prefix === 'D' || clean.includes('_bbl_') || compId.includes('bbl')) {
					return transformBblPbp(gameId, rawData);
				}
				if (prefix === 'K' || clean.includes('_lkl_') || compId.includes('lkl')) {
					return transformLklPbp(gameId, rawData);
				}
				if (prefix === 'V' || clean.includes('_aba_') || compId.includes('aba')) {
					return transformAbaPbp(gameId, rawData);
				}
				if (prefix === 'N' || clean.includes('_bnxt_') || compId.includes('bnxt')) {
					return transformBnxtPbp(gameId, rawData);
				}
				if (prefix === 'F' || clean.includes('_korisliiga_') || compId.includes('korisliiga') || compId.includes('finnish_korsiliiga')) {
					return transformKorisliigaPbp(gameId, rawData);
				}
				return transformEuroleaguePbp(gameId, rawData);
			};
		} else {
			throw new Error(`PBP transformation not implemented for league: ${league}`);
		}

		for (const { dir, fileName } of jsonFilesMap) {
			const filePath = path.join(dir, fileName);
			try {
				const content = await fs.readFile(filePath, 'utf8');
				const rawData = JSON.parse(content);
				if (!rawData) continue;
				const gameId = fileName.replace('.json', '');
				const result = transformFn(gameId, rawData);
				if (result && Array.isArray(result.events)) {
					allEvents.push(...result.events);
				}
				if (result && Array.isArray(result.stints)) {
					allStints.push(...result.stints);
				}
			} catch (err) {
				console.error(`❌ Failed to transform PBP file ${filePath}:`, err);
				throw err;
			}
		}

		const pbpResult = { events: allEvents, stints: allStints };
		const cacheKey = requestedComps && requestedComps !== 'all' ? requestedComps.replaceAll(',', '_') : 'all';
		const cacheDir = path.resolve(outputDirectory, league, 'pbp', cacheKey, String(year));
		await fs.mkdir(cacheDir, { recursive: true });
		const cachePath = path.join(cacheDir, 'transformed.json');
		await fs.writeFile(cachePath, JSON.stringify(pbpResult, null, 2), 'utf8');

		console.log(`💾 Transformed PBP output cached to ${cachePath}`);
		console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${allEvents.length} event rows and ${allStints.length} stint rows.\n`);

		return pbpResult;
	}

	if (league.toLowerCase().startsWith('europe')) {
		const europeSchedules = options.schedules || (options.schedule ? [options.schedule] : []);
		const europeCompetitionFilter = requestedComps === 'all' ? null : requestedComps.split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
		if (!europeSchedules.length) {
			const scheduleCompetitions = europeCompetitionFilter || [...new Set(Object.values(EUROPE_LEAGUE_REGISTRY).flatMap(config => config.competitions))];
			for (const competition of scheduleCompetitions) {
				try {
					europeSchedules.push(JSON.parse(await fs.readFile(path.resolve('data/raw/europe', `schedule_${competition}_${year}.json`), 'utf8')));
				} catch {
					// Some registered European providers do not expose a full season schedule.
				}
			}
		}
		const result = await transformEurope(rawDir, year, {
			...(europeCompetitionFilter ? { competitions: europeCompetitionFilter } : {}),
			...(europeSchedules.length ? { schedules: europeSchedules } : {}),
		});

		// Apply supplemental overrides if present
		try {
			const overridesPath = path.resolve('config', `${league}_overrides.json`);
			const overridesContent = await fs.readFile(overridesPath, 'utf8');
			const overrides = JSON.parse(overridesContent);
			console.log(`🔧 Applying game score overrides from ${overridesPath}...`);
			for (const team of result.teams) {
				const gameOverride = overrides[team.game_id];
				if (gameOverride && gameOverride[team.team_id] !== undefined) {
					team.pts = Number(gameOverride[team.team_id]);
				}
			}
		} catch (e) {
			// Ignore if not present
		}

		// Cache the transformed data to disk
		const cacheDir = path.resolve(outputDirectory, league, String(year));
		await fs.mkdir(cacheDir, { recursive: true });
		const cachePath = path.join(cacheDir, 'transformed.json');
		await fs.writeFile(cachePath, JSON.stringify(result, null, 2), 'utf8');

		console.log(`💾 Transformed output cached to ${cachePath}`);
		console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${result.players.length} player rows, ${result.teams.length} team rows, and referential mappings.\n`);

		return result;
	}

	if (league.toLowerCase() === 'cba' || league.toLowerCase().startsWith('cba')) {
		const result = await transformCBA(rawDir, year);

		// Apply generic system game score overrides if present
		try {
			const overridesPath = path.resolve('config', `${league}_overrides.json`);
			const overridesContent = await fs.readFile(overridesPath, 'utf8');
			const overrides = JSON.parse(overridesContent);
			console.log(`🔧 Applying game score overrides from ${overridesPath}...`);
			for (const team of result.teams) {
				const gameOverride = overrides[team.game_id];
				if (gameOverride && gameOverride[team.team_id] !== undefined) {
					console.log(`🔧 Overriding team ${team.team_id} score in game ${team.game_id} to ${gameOverride[team.team_id]}`);
					team.pts = Number(gameOverride[team.team_id]);
				}
			}
		} catch (e) {
			// Ignore if file doesn't exist or is unparseable
		}

		// Cache the transformed data to disk
		const cacheDir = path.resolve(outputDirectory, league, String(year));
		await fs.mkdir(cacheDir, { recursive: true });
		const cachePath = path.join(cacheDir, 'transformed.json');
		await fs.writeFile(cachePath, JSON.stringify(result, null, 2), 'utf8');

		console.log(`💾 Transformed output cached to ${cachePath}`);
		console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${result.players.length} player rows and ${result.teams.length} team rows.\n`);

		return result;
	}

	if (league.toLowerCase() === 'bleague' || league.toLowerCase().startsWith('bleague')) {
		const result = await transformBLeague(rawDir, year, { schedule: options.schedule });
		result.games = result.games || [];

		// Apply generic system game score overrides if present
		try {
			const overridesPath = path.resolve('config', `${league}_overrides.json`);
			const overridesContent = await fs.readFile(overridesPath, 'utf8');
			const overrides = JSON.parse(overridesContent);
			console.log(`🔧 Applying game score overrides from ${overridesPath}...`);
			for (const team of result.teams) {
				const gameOverride = overrides[team.game_id];
				if (gameOverride && gameOverride[team.team_id] !== undefined) {
					console.log(`🔧 Overriding team ${team.team_id} score in game ${team.game_id} to ${gameOverride[team.team_id]}`);
					team.pts = Number(gameOverride[team.team_id]);
				}
			}
		} catch (e) {
			// Ignore if file doesn't exist or is unparseable
		}

		// Cache the transformed data to disk
		const cacheDir = path.resolve(outputDirectory, league, String(year));
		await fs.mkdir(cacheDir, { recursive: true });
		const cachePath = path.join(cacheDir, 'transformed.json');
		await fs.writeFile(cachePath, JSON.stringify(result, null, 2), 'utf8');

		console.log(`💾 Transformed output cached to ${cachePath}`);
		console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${result.players.length} player rows and ${result.teams.length} team rows.\n`);

		return result;
	}

	let files = [];
	try {
		files = await fs.readdir(rawDir);
	} catch (error) {
		console.warn(`⚠️ Raw data directory does not exist or cannot be read: ${rawDir}`);
		console.warn(`💡 Hint: Ensure you have executed Stage 1 [EXTRACT] first (e.g., node run.js --league=${league} --years=${year} --step=extract,transform,load)`);
		return { players: [], teams: [] };
	}

	const jsonFiles = files.filter(f => f.endsWith('.json'));
	console.log(`📂 Found ${jsonFiles.length} raw JSON files to transform.`);

	const allPlayers = [];
	const allTeams = [];
	const allGames = [];
	const catalogCompetitions = [];
	const catalogTeams = new Map();
	const catalogAliases = new Map();
	const catalogPlayers = new Map();
	const catalogGames = [];

	// Load Mexico team mappings config once outside the loop
	let mexicoMappings = {};
	if (league.toLowerCase() === 'mexico' || league.toLowerCase().startsWith('mexico')) {
		try {
			const mappingPath = path.resolve('config/mexico_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				mexicoMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load Mexico team mappings:', e.message);
		}
	}

	// Load Canada team mappings config once outside the loop
	let canadaMappings = {};
	if (league.toLowerCase() === 'canada' || league.toLowerCase().startsWith('canada')) {
		try {
			const mappingPath = path.resolve('config/canada_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				canadaMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load Canada team mappings:', e.message);
		}
	}

	// Load Puerto Rico team mappings config once outside the loop
	let puertoricoMappings = {};
	if (league.toLowerCase() === 'puertorico' || league.toLowerCase().startsWith('puertorico')) {
		try {
			const mappingPath = path.resolve('config/puertorico_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				puertoricoMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load Puerto Rico team mappings:', e.message);
		}
	}

	// Load South America team mappings config once outside the loop
	let southamericaMappings = {};
	if (league.toLowerCase() === 'southamerica' || league.toLowerCase().startsWith('southamerica')) {
		try {
			const mappingPath = path.resolve('config/southamerica_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				southamericaMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load South America team mappings:', e.message);
		}
	}

	// Load NBL team mappings config once outside the loop
	let nblMappings = {};
	let nblSchedule = options.schedule || null;
	const nblScheduleTeams = new Map();
	const nblTeamNames = new Map();
	if (league.toLowerCase() === 'nbl' || league.toLowerCase().startsWith('nbl')) {
		try {
			const mappingPath = path.resolve('config/nbl_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				nblMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load NBL team mappings:', e.message);
		}
		if (!nblSchedule) {
			try {
				nblSchedule = JSON.parse(await fs.readFile(path.resolve('data/raw/nbl', `schedule_${year}.json`), 'utf8'));
			} catch {
				nblSchedule = null;
			}
		}
		const scheduleRows = Array.isArray(nblSchedule?.data) ? nblSchedule.data : Array.isArray(nblSchedule) ? nblSchedule : [];
		for (const match of scheduleRows) {
			for (const team of [match?.home_team, match?.away_team]) {
				if (!team) continue;
				const name = BaseNormalizer.cleanString(team.name || team.external_team_name || '');
				const canonicalId = nblMappings[name.toUpperCase()] || name.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				for (const key of [team.external_id, team.id]) if (key !== undefined && key !== null) nblScheduleTeams.set(String(key), team);
				if (name) nblTeamNames.set(name.toUpperCase(), canonicalId);
			}
		}
	}

	// Load Asia team mappings config once outside the loop
	let asiaMappings = {};
	if (league.toLowerCase() === 'asia' || league.toLowerCase().startsWith('asia')) {
		try {
			const mappingPath = path.resolve('config/asia_team_mappings.json');
			const mappingContent = await fs.readFile(mappingPath, 'utf8');
			const parsed = JSON.parse(mappingContent);
			for (const [k, v] of Object.entries(parsed)) {
				asiaMappings[k.toUpperCase().trim()] = v;
			}
		} catch (e) {
			console.warn('⚠️ Could not load Asia team mappings:', e.message);
		}
	}

	for (const fileName of jsonFiles) {
		const filePath = path.join(rawDir, fileName);
		try {
			const content = await fs.readFile(filePath, 'utf8');
			const rawData = JSON.parse(content);

			if (!rawData) {
				continue;
			}

			const wnbaGameId = String(rawData.parameters?.GameID || rawData.gameId || '').trim();
			if (BaseNormalizer.isGameUnplayed(rawData, league)) {
				console.log(`⏭️ [Transform] Skipping unplayed/future game: ${fileName}`);
				continue;
			}

			if (league.toLowerCase() === 'wnba') {
				const gameId = wnbaGameId;
				if (!gameId) continue;
				const resultSets = Array.isArray(rawData.resultSets) ? rawData.resultSets : [];
				const teamSet = resultSets.find(set => set.name === 'TeamStats');
				const playerSet = resultSets.find(set => set.name === 'PlayerStats');
				const rawTeams = mapResultSet(teamSet);
				const rawPlayers = mapResultSet(playerSet);
				if (rawTeams.length > 0 && rawPlayers.length > 0 && Number(rawData.gameStatus) !== 1) {
					for (const team of rawTeams) {
						const teamId = String(team.TEAM_ID);
						const teamName = BaseNormalizer.cleanString(team.TEAM_NAME || team.TEAM_ABBREVIATION || teamId);
						allTeams.push({
							game_id: gameId, team_id: Number(team.TEAM_ID), team_name: teamName,
							team_abbreviation: BaseNormalizer.cleanString(team.TEAM_ABBREVIATION || ''),
							team_city: BaseNormalizer.cleanString(team.TEAM_CITY || ''), min: team.MIN ? String(team.MIN) : null,
							fgm: Number(team.FGM || 0), fga: Number(team.FGA || 0), fg_pct: Number(team.FG_PCT || 0),
							fg3m: Number(team.FG3M || 0), fg3a: Number(team.FG3A || 0), fg3_pct: Number(team.FG3_PCT || 0),
							ftm: Number(team.FTM || 0), fta: Number(team.FTA || 0), ft_pct: Number(team.FT_PCT || 0),
							oreb: Number(team.OREB || 0), dreb: Number(team.DREB || 0), reb: Number(team.REB || 0),
							ast: Number(team.AST || 0), stl: Number(team.STL || 0), blk: Number(team.BLK || 0),
							tov: Number(team.TO || 0), pf: Number(team.PF || 0), pts: Number(team.PTS || 0),
							plus_minus: Number(team.PLUS_MINUS || 0),
							ts_pct: BaseNormalizer.calculateTSPct(Number(team.PTS || 0), Number(team.FGA || 0), Number(team.FTA || 0)),
							efg_pct: BaseNormalizer.calculateEFGPct(Number(team.FGM || 0), Number(team.FG3M || 0), Number(team.FGA || 0)),
							season: String(year), league: 'wnba', synced: 0,
						});
					}
					for (const player of rawPlayers) {
						if (!player.PLAYER_ID) continue;
						const pts = Number(player.PTS || 0), fgm = Number(player.FGM || 0), fga = Number(player.FGA || 0);
						const fg3m = Number(player.FG3M || 0), fg3a = Number(player.FG3A || 0), fta = Number(player.FTA || 0);
						const ftm = Number(player.FTM || 0), oreb = Number(player.OREB || 0), dreb = Number(player.DREB || 0);
						const ast = Number(player.AST || 0), stl = Number(player.STL || 0), blk = Number(player.BLK || 0);
						const pf = Number(player.PF || 0), tov = Number(player.TO || 0);
						const name = BaseNormalizer.cleanString(player.PLAYER_NAME || '');
						allPlayers.push({
							game_id: gameId, player_id: Number(player.PLAYER_ID), player_name: name,
							normalized_name: BaseNormalizer.normalizeName(name), team_id: Number(player.TEAM_ID),
							team_abbreviation: BaseNormalizer.cleanString(player.TEAM_ABBREVIATION || ''),
							team_city: BaseNormalizer.cleanString(player.TEAM_CITY || ''),
							start_position: BaseNormalizer.cleanString(player.START_POSITION || ''),
							comment: BaseNormalizer.cleanString(player.COMMENT || ''),
							min: player.MIN ? String(player.MIN) : null, fgm, fga,
							fg_pct: Number(player.FG_PCT || 0), fg3m, fg3a, fg3_pct: Number(player.FG3_PCT || 0),
							ftm, fta, ft_pct: Number(player.FT_PCT || 0), oreb, dreb,
							reb: Number(player.REB || 0), ast, stl, blk, tov, pf, pts,
							plus_minus: Number(player.PLUS_MINUS || 0),
							ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
							efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
							game_score: BaseNormalizer.calculateGameScore(pts, fgm, fga, fta, ftm, oreb, dreb, stl, ast, blk, pf, tov),
							season: String(year), league: 'wnba', synced: 0,
						});
					}
				}
				continue;
			}

			if (league.toLowerCase() === 'mexico' || league.toLowerCase().startsWith('mexico')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveMexicoTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (mexicoMappings[upper]) {
						return mexicoMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processMexicoTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveMexicoTeam(rawTeamName);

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
						league: 'mexico',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
						const pFgm = Number(pStats.fgm ?? 0);
						const pFga = Number(pStats.fga ?? 0);
						const pFg3m = Number(pStats.fg3m ?? 0);
						const pFg3a = Number(pStats.threePointersAttempted ?? pStats.fg3a ?? 0);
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
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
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
							league: 'mexico',
							synced: 0
						});
					}
				};

				processMexicoTeam(rawData.homeTeam, true, awayScore);
				processMexicoTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'canada' || league.toLowerCase().startsWith('canada')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveCanadaTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (canadaMappings[upper]) {
						return canadaMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processCanadaTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveCanadaTeam(rawTeamName);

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
						plus_minus: isHome ? (pts - otherScore) : (pts - otherScore),
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: 'canada',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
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
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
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
							league: 'canada',
							synced: 0
						});
					}
				};

				processCanadaTeam(rawData.homeTeam, true, awayScore);
				processCanadaTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'puertorico' || league.toLowerCase().startsWith('puertorico')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolvePuertoRicoTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (puertoricoMappings[upper]) {
						return puertoricoMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processPuertoRicoTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolvePuertoRicoTeam(rawTeamName);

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
						league: 'puertorico',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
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
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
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
							league: 'puertorico',
							synced: 0
						});
					}
				};

				processPuertoRicoTeam(rawData.homeTeam, true, awayScore);
				processPuertoRicoTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'southamerica' || league.toLowerCase().startsWith('southamerica')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveSouthAmericaTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (southamericaMappings[upper]) {
						return southamericaMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processSouthAmericaTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveSouthAmericaTeam(rawTeamName);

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
						league: 'southamerica',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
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
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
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
							league: 'southamerica',
							synced: 0
						});
					}
				};

				processSouthAmericaTeam(rawData.homeTeam, true, awayScore);
				processSouthAmericaTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'asia' || league.toLowerCase().startsWith('asia')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveAsiaTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (asiaMappings[upper]) {
						return asiaMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processAsiaTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveAsiaTeam(rawTeamName);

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
						league: 'asia',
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
							league: 'asia',
							synced: 0
						});
					}

					// Points Reconciliation: Check for variance between team total score and player point sums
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
							league: 'asia',
							synced: 0
						});
					}
				};

				processAsiaTeam(rawData.homeTeam, true, awayScore);
				processAsiaTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'nbl' || league.toLowerCase().startsWith('nbl')) {
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;

				const resolveNblTeam = (rawName) => {
					const clean = BaseNormalizer.cleanString(rawName);
					const upper = clean.toUpperCase();
					if (nblMappings[upper]) {
						return nblMappings[upper];
					}
					return clean.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				};

				const homeScore = Number(rawData.homeTeam?.score ?? 0);
				const awayScore = Number(rawData.awayTeam?.score ?? 0);

				const processNblTeam = (teamObj, isHome, otherScore) => {
					if (!teamObj) return;
					const rawTeamName = teamObj.teamName || '';
					const canonicalTeamId = resolveNblTeam(rawTeamName);
					const officialTeam = nblScheduleTeams.get(String(teamObj.teamId || ''));
					const teamAbbreviation = officialTeam?.team_code || '';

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
						team_abbreviation: teamAbbreviation,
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
						league: 'nbl',
						synced: 0
					});

					for (const p of players) {
						const pStats = p.statistics || {};
						const rawPlayerName = p.playerName || '';
						const pPts = Number(pStats.pts ?? 0);
						const pFgm = Number(pStats.fgm ?? 0);
						const pFga = Number(pStats.fga ?? 0);
						const pFg3m = Number(pStats.fg3m ?? 0);
						const pFg3a = Number(pStats.fg3a ?? pStats.threePointersAttempted ?? 0);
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
							player_id: p.playerId || BaseNormalizer.normalizeName(rawPlayerName).toLowerCase().replace(/\s+/g, '-'),
							player_name: BaseNormalizer.cleanString(rawPlayerName),
							normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
							team_id: canonicalTeamId,
							team_abbreviation: teamAbbreviation,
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
							league: 'nbl',
							synced: 0
						});
					}
				};

				processNblTeam(rawData.homeTeam, true, awayScore);
				processNblTeam(rawData.awayTeam, false, homeScore);
			} else if (league.toLowerCase() === 'nba') {
				// Direct flat Next.js structure parsing for NBA
				const gameId = String(rawData.gameId || '').trim();
				if (!gameId) continue;
				const homeTeam = rawData.homeTeam;
				const awayTeam = rawData.awayTeam;

				const processNBATeam = (teamObj) => {
					if (!teamObj) return;
					const teamId = Number(teamObj.teamId || 0);
					const teamName = teamObj.teamName ? BaseNormalizer.cleanString(teamObj.teamName) : '';
					const teamCity = teamObj.teamCity ? BaseNormalizer.cleanString(teamObj.teamCity) : '';
					const teamAbbrev = teamObj.teamTricode ? BaseNormalizer.cleanString(teamObj.teamTricode) : '';

					const tStats = teamObj.statistics || {};
					const pts = Number(tStats.points ?? 0);
					const fgm = Number(tStats.fieldGoalsMade ?? 0);
					const fga = Number(tStats.fieldGoalsAttempted ?? 0);
					const fg3m = Number(tStats.threePointersMade ?? 0);
					const fg3a = Number(tStats.threePointersAttempted ?? 0);
					const ftm = Number(tStats.freeThrowsMade ?? 0);
					const fta = Number(tStats.freeThrowsAttempted ?? 0);
					const oreb = Number(tStats.reboundsOffensive ?? 0);
					const dreb = Number(tStats.reboundsDefensive ?? 0);
					const stl = Number(tStats.steals ?? 0);
					const ast = Number(tStats.assists ?? 0);
					const blk = Number(tStats.blocks ?? 0);
					const pf = Number(tStats.foulsPersonal ?? 0);
					const tov = Number(tStats.turnovers ?? 0);

					const fullTeamName = `${teamCity} ${teamName}`.trim();

					allTeams.push({
						game_id: gameId,
						team_id: teamId,
						team_name: fullTeamName,
						team_abbreviation: teamAbbrev,
						team_city: teamCity,
						min: tStats.minutes ? String(BaseNormalizer.parseMinutesToFloat(tStats.minutes)) : null,
						fgm,
						fga,
						fg_pct: Number(tStats.fieldGoalsPercentage ?? 0.0),
						fg3m,
						fg3a,
						fg3_pct: Number(tStats.threePointersPercentage ?? 0.0),
						ftm,
						fta,
						ft_pct: Number(tStats.freeThrowsPercentage ?? 0.0),
						oreb,
						dreb,
						reb: Number(tStats.reboundsTotal ?? 0),
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: Number(tStats.plusMinusPoints ?? 0.0),
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: 'nba',
						synced: 0
					});

					const players = teamObj.players || [];

					// Deduplicate players with identical personIds by keeping the entry with played minutes
					const playersMap = new Map();
					for (const p of players) {
						const playerId = Number(p.personId || 0);
						if (!playerId) continue;

						if (!playersMap.has(playerId)) {
							playersMap.set(playerId, []);
						}
						playersMap.get(playerId).push(p);
					}

					const deduplicatedPlayers = [];
					for (const [playerId, group] of playersMap.entries()) {
						if (group.length === 1) {
							deduplicatedPlayers.push(group[0]);
						} else {
							// Find the first one with non-empty minutes
							const played = group.find(p => p.statistics?.minutes && p.statistics.minutes !== "");
							if (played) {
								deduplicatedPlayers.push(played);
							} else {
								// Fallback to the first one
								deduplicatedPlayers.push(group[0]);
							}
						}
					}

					for (const p of deduplicatedPlayers) {
						const playerId = Number(p.personId || 0);
						if (!playerId) continue;

						const firstName = p.firstName || '';
						const familyName = p.familyName || '';
						const rawPlayerName = `${firstName} ${familyName}`.trim();

						const pStats = p.statistics || {};
						const pPts = Number(pStats.points ?? 0);
						const pFgm = Number(pStats.fieldGoalsMade ?? 0);
						const pFga = Number(pStats.fieldGoalsAttempted ?? 0);
						const pFg3m = Number(pStats.threePointersMade ?? 0);
						const pFg3a = Number(pStats.threePointersAttempted ?? 0);
						const pFtm = Number(pStats.freeThrowsMade ?? 0);
						const pFta = Number(pStats.freeThrowsAttempted ?? 0);
						const pOreb = Number(pStats.reboundsOffensive ?? 0);
						const pDreb = Number(pStats.reboundsDefensive ?? 0);
						const pStl = Number(pStats.steals ?? 0);
						const pAst = Number(pStats.assists ?? 0);
						const pBlk = Number(pStats.blocks ?? 0);
						const pPf = Number(pStats.foulsPersonal ?? 0);
						const pTov = Number(pStats.turnovers ?? 0);

						allPlayers.push({
							game_id: gameId,
							player_id: playerId,
							player_name: BaseNormalizer.cleanString(rawPlayerName),
							normalized_name: BaseNormalizer.normalizeName(rawPlayerName),
							team_id: teamId,
							team_abbreviation: teamAbbrev,
							team_city: teamCity,
							start_position: p.position ? BaseNormalizer.cleanString(p.position) : '',
							comment: p.comment ? BaseNormalizer.cleanString(p.comment) : '',
							min: pStats.minutes ? String(BaseNormalizer.parseMinutesToFloat(pStats.minutes)) : null,
							fgm: pFgm,
							fga: pFga,
							fg_pct: Number(pStats.fieldGoalsPercentage ?? 0.0),
							fg3m: pFg3m,
							fg3a: pFg3a,
							fg3_pct: Number(pStats.threePointersPercentage ?? 0.0),
							ftm: pFtm,
							fta: pFta,
							ft_pct: Number(pStats.freeThrowsPercentage ?? 0.0),
							oreb: pOreb,
							dreb: pDreb,
							reb: Number(pStats.reboundsTotal ?? 0),
							ast: pAst,
							stl: pStl,
							blk: pBlk,
							tov: pTov,
							pf: pPf,
							pts: pPts,
							plus_minus: Number(pStats.plusMinusPoints ?? 0.0),
							ts_pct: BaseNormalizer.calculateTSPct(pPts, pFga, pFta),
							efg_pct: BaseNormalizer.calculateEFGPct(pFgm, pFg3m, pFga),
							game_score: BaseNormalizer.calculateGameScore(
								pPts, pFgm, pFga, pFta, pFtm, pOreb, pDreb, pStl, pAst, pBlk, pPf, pTov
							),
							season: String(year),
							league: 'nba',
							synced: 0
						});
					}
				};

				processNBATeam(rawData.homeTeam);
				processNBATeam(rawData.awayTeam);
			} else {
				if (!Array.isArray(rawData.resultSets)) {
					continue;
				}

				const playerStatsSet = rawData.resultSets.find(s => s.name === 'PlayerStats');
				const teamStatsSet = rawData.resultSets.find(s => s.name === 'TeamStats');

				const rawPlayers = mapResultSet(playerStatsSet);
				const rawTeams = mapResultSet(teamStatsSet);

				// Transform Players
				for (const p of rawPlayers) {
					const gameId = String(p.GAME_ID || '').trim();
					const playerId = Number(p.PLAYER_ID || 0);

					if (!gameId || !playerId) continue;

					const pts = Number(p.PTS ?? 0);
					const fgm = Number(p.FGM ?? 0);
					const fga = Number(p.FGA ?? 0);
					const fg3m = Number(p.FG3M ?? 0);
					const fg3a = Number(p.FG3A ?? 0);
					const ftm = Number(p.FTM ?? 0);
					const fta = Number(p.FTA ?? 0);
					const oreb = Number(p.OREB ?? 0);
					const dreb = Number(p.DREB ?? 0);
					const stl = Number(p.STL ?? 0);
					const ast = Number(p.AST ?? 0);
					const blk = Number(p.BLK ?? 0);
					const pf = Number(p.PF ?? 0);
					const tov = Number(p.TO ?? p.TOV ?? p.TURNOVERS ?? 0); // Handle TO/TOV keyword variations safely

					allPlayers.push({
						game_id: gameId,
						player_id: playerId,
						player_name: p.PLAYER_NAME ? BaseNormalizer.cleanString(p.PLAYER_NAME) : '',
						normalized_name: p.PLAYER_NAME ? BaseNormalizer.normalizeName(p.PLAYER_NAME) : '',
						team_id: Number(p.TEAM_ID || 0),
						team_abbreviation: p.TEAM_ABBREVIATION ? BaseNormalizer.cleanString(p.TEAM_ABBREVIATION) : '',
						team_city: p.TEAM_CITY ? BaseNormalizer.cleanString(p.TEAM_CITY) : '',
						start_position: p.START_POSITION ? BaseNormalizer.cleanString(p.START_POSITION) : '',
						comment: p.COMMENT ? BaseNormalizer.cleanString(p.COMMENT) : '',
						min: p.MIN ? String(p.MIN).trim() : null,
						fgm,
						fga,
						fg_pct: Number(p.FG_PCT ?? 0.0),
						fg3m,
						fg3a,
						fg3_pct: Number(p.FG3_PCT ?? 0.0),
						ftm,
						fta,
						ft_pct: Number(p.FT_PCT ?? 0.0),
						oreb,
						dreb,
						reb: Number(p.REB ?? 0),
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: Number(p.PLUS_MINUS ?? 0.0),
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						game_score: BaseNormalizer.calculateGameScore(
							pts, fgm, fga, fta, ftm, oreb, dreb, stl, ast, blk, pf, tov
						),
						season: String(year),
						league: String(league),
						synced: 0
					});
				}

				// Transform Teams
				for (const t of rawTeams) {
					const gameId = String(t.GAME_ID || '').trim();
					const teamId = Number(t.TEAM_ID || 0);

					if (!gameId || !teamId) continue;

					const pts = Number(t.PTS ?? 0);
					const fgm = Number(t.FGM ?? 0);
					const fga = Number(t.FGA ?? 0);
					const fg3m = Number(t.FG3M ?? 0);
					const fg3a = Number(t.FG3A ?? 0);
					const ftm = Number(t.FTM ?? 0);
					const fta = Number(t.FTA ?? 0);
					const oreb = Number(t.OREB ?? 0);
					const dreb = Number(t.DREB ?? 0);
					const stl = Number(t.STL ?? 0);
					const ast = Number(t.AST ?? 0);
					const blk = Number(t.BLK ?? 0);
					const pf = Number(t.PF ?? 0);
					const tov = Number(t.TO ?? t.TOV ?? t.TURNOVERS ?? 0);

					allTeams.push({
						game_id: gameId,
						team_id: teamId,
						team_name: t.TEAM_NAME ? BaseNormalizer.cleanString(t.TEAM_NAME) : '',
						team_abbreviation: t.TEAM_ABBREVIATION ? BaseNormalizer.cleanString(t.TEAM_ABBREVIATION) : '',
						team_city: t.TEAM_CITY ? BaseNormalizer.cleanString(t.TEAM_CITY) : '',
						min: t.MIN ? String(t.MIN).trim() : null,
						fgm,
						fga,
						fg_pct: Number(t.FG_PCT ?? 0.0),
						fg3m,
						fg3a,
						fg3_pct: Number(t.FG3_PCT ?? 0.0),
						ftm,
						fta,
						ft_pct: Number(t.FT_PCT ?? 0.0),
						oreb,
						dreb,
						reb: Number(t.REB ?? 0),
						ast,
						stl,
						blk,
						tov,
						pf,
						pts,
						plus_minus: Number(t.PLUS_MINUS ?? 0.0),
						ts_pct: BaseNormalizer.calculateTSPct(pts, fga, fta),
						efg_pct: BaseNormalizer.calculateEFGPct(fgm, fg3m, fga),
						season: String(year),
						league: String(league),
						synced: 0
					});
				}
			}
		} catch (error) {
			console.error(`❌ Failed to transform file ${filePath}:`, error);
			throw error;
		}
	}
	if (league.toLowerCase() === 'nba') {
		const scheduleGames = new Map();
		let schedule;
		try {
			const { NBAScraper } = await import('../scrapers/nba/nba.mjs');
			schedule = await new NBAScraper().getSeasonSchedule(year);
		} catch (error) {
			console.warn(`⚠️ NBA schedule cache unavailable for ${year}; games catalog will be empty until extraction downloads it.`);
		}
		const addGame = (game, id, date, home, away) => {
			if (!id || !date || !home?.tid || !away?.tid) return;
			scheduleGames.set(String(id), {
				id: String(id), competition_id: 'nba', season_id: String(year), game_date: String(date).slice(0, 10),
				home_team_id: String(home.tid), away_team_id: String(away.tid),
				home_score: Number.isFinite(Number(home.s)) && home.s !== '' ? Number(home.s) : null,
				away_score: Number.isFinite(Number(away.s)) && away.s !== '' ? Number(away.s) : null
			});
		};
		if (Array.isArray(schedule?.lscd)) {
			for (const month of schedule.lscd) for (const game of month?.mscd?.g || []) addGame(game, game.gid, game.gdte, game.h, game.v);
		} else if (Array.isArray(schedule?.leagueSchedule?.gameDates)) {
			for (const date of schedule.leagueSchedule.gameDates) for (const game of date?.games || []) {
				const home = game.homeTeam || {};
				const away = game.awayTeam || {};
				addGame(game, game.gameId, game.gameDateUTC || game.gameDateTimeUTC || date.gameDate, { tid: home.teamId, s: home.score }, { tid: away.teamId, s: away.score });
			}
		}
		const transformedScheduleIds = new Set();
		// Keep every source schedule row, including games whose box score is not available yet.
		// The API's live feed routing needs canonical game IDs before the first completed-game ETL.
		for (const [gameId, scheduleGame] of scheduleGames) {
			allGames.push(scheduleGame);
			transformedScheduleIds.add(gameId);
		}
		for (const gameId of new Set(allTeams.map(team => String(team.game_id)))) {
			if (transformedScheduleIds.has(gameId)) continue;
			const gameTeams = allTeams.filter(team => String(team.game_id) === gameId);
			if (gameTeams.length !== 2) continue;
			const rawGame = JSON.parse(await fs.readFile(path.join(rawDir, `${gameId}.json`), 'utf8'));
			const dateValue = rawGame.gameDateTimeUTC || rawGame.gameDate || rawGame.gameTimeUTC;
			const dateMatch = String(rawGame.gameCode || '').match(/^(\d{4})(\d{2})(\d{2})\//);
			const date = dateValue ? String(dateValue).slice(0, 10) : (dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : '');
			if (!date) continue;
			const home = rawGame.homeTeam;
			const away = rawGame.awayTeam;
			if (!home?.teamId || !away?.teamId) continue;
			allGames.push({
				id: gameId, competition_id: 'nba', season_id: String(year), game_date: date,
				home_team_id: String(home.teamId), away_team_id: String(away.teamId),
				home_score: Number(home.statistics?.points ?? 0), away_score: Number(away.statistics?.points ?? 0)
			});
		}
	}

	const result = { players: allPlayers, teams: allTeams, games: allGames };
	if (league.toLowerCase() === 'wnba') {
		const catalog = new Map(catalogGames.map(game => [game.id, game]));
		let schedule = options.schedule || null;
		if (!schedule) {
			try {
				schedule = JSON.parse(await fs.readFile(path.resolve('data/raw/wnba', `schedule_${year}.json`), 'utf8'));
			} catch {
				schedule = null;
			}
		}
		const scheduleGames = Array.isArray(schedule?.lscd)
			? schedule.lscd.flatMap(month => month?.mscd?.g || [])
			: Array.isArray(schedule?.leagueSchedule?.gameDates)
				? schedule.leagueSchedule.gameDates.flatMap(date => (date?.games || []).map(game => ({ ...game, _scheduleDate: date.gameDate })))
				: [];
		for (const game of scheduleGames) {
			const id = String(game.gid || game.gameId || '').trim();
			const home = game.h || game.homeTeam || {};
			const away = game.v || game.awayTeam || {};
			const homeId = String(home.tid || home.teamId || '');
			const awayId = String(away.tid || away.teamId || '');
			const rawDate = game.gdte || game.gameDateUTC || game.gameDateTimeUTC || game.gameDateEst || game._scheduleDate || '';
			const date = String(rawDate).slice(0, 10);
			if (!id || !date || !homeId || !awayId) continue;
			const statusCode = Number(game.gameStatus ?? game.st);
			const statusText = String(game.gameStatusText ?? game.stt ?? '').toLowerCase();
			const isFinal = statusCode === 3 || /final/.test(statusText);
			const postponedFlag = String(game.postponedStatus ?? '').toUpperCase() === 'Y';
			for (const [teamId, sourceTeam] of [[homeId, home], [awayId, away]]) {
				if (!catalogTeams.has(teamId)) {
					const name = BaseNormalizer.cleanString(sourceTeam.tn || sourceTeam.teamName || sourceTeam.tc || teamId);
					catalogTeams.set(teamId, { id: teamId, canonical_name: name, country_code: 'US', primary_domestic_league_id: 'wnba' });
				}
			}
			if (!catalogCompetitions.length) catalogCompetitions.push({ id: 'wnba', name: "Women's National Basketball Association", type: 'league' });
			const prior = catalog.get(id);
			catalog.set(id, {
				id, competition_id: 'wnba', season_id: `WNBA${year}`, game_date: date,
				home_team_id: homeId, away_team_id: awayId,
				home_score: prior?.home_score ?? (isFinal && Number.isFinite(Number(home.score ?? home.s)) ? Number(home.score ?? home.s) : null),
				away_score: prior?.away_score ?? (isFinal && Number.isFinite(Number(away.score ?? away.s)) ? Number(away.score ?? away.s) : null),
				game_state: isFinal ? 'final' : postponedFlag ? 'postponed' : /cancel/.test(statusText) ? 'cancelled' : 'scheduled',
				scheduled_start: game.gameDateTimeUTC || game.gameDateUTC || null,
			});
		}
		result.games = [...catalog.values()].sort((a, b) => a.game_date.localeCompare(b.game_date) || a.id.localeCompare(b.id));
		result.competitions = catalogCompetitions;
		result.catalog_teams = [...catalogTeams.values()];
	}
	if (league.toLowerCase() === 'nbl' || league.toLowerCase().startsWith('nbl')) {
		const schedule = nblSchedule;
		const scheduleRows = Array.isArray(schedule?.data) ? schedule.data : Array.isArray(schedule) ? schedule : [];
		const includedMatches = new Map();
		for (const match of scheduleRows) {
			const matchType = String(match?.match_type ?? '').toLowerCase();
			const seasonType = String(match?.season?.season_type ?? match?.season_type ?? '').toLowerCase();
			const isInSeasonTournament = seasonType === 'in_season';
			const isRegularOrPostseason = ['regular', 'regular_season', 'postseason', 'playoffs', 'finals'].includes(matchType) || ['regular', 'postseason', 'playoffs', 'finals'].includes(seasonType);
			if (!match?.id || (!isRegularOrPostseason && !isInSeasonTournament)) continue;
			const home = match.home_team || {};
			const away = match.away_team || {};
			const resolveScheduleTeam = (source) => {
				const name = BaseNormalizer.cleanString(source?.name || source?.external_team_name || '');
				const canonicalId = nblMappings[name.toUpperCase()] || name.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				const team = { id: canonicalId, canonical_name: name || canonicalId, country_code: 'AU', primary_domestic_league_id: 'nbl', abbreviation: String(source?.team_code || '') || null };
				catalogTeams.set(canonicalId, team);
				for (const alias of [name, source?.team_code, source?.id, source?.external_id, source?.external_team_name]) {
					if (alias !== undefined && alias !== null && String(alias).trim()) catalogAliases.set(String(alias).trim(), { alias: String(alias).trim(), team_id: canonicalId });
				}
				for (const key of [source?.external_id, source?.id]) if (key !== undefined && key !== null) nblScheduleTeams.set(String(key), source);
				if (name) nblTeamNames.set(name.toUpperCase(), canonicalId);
				return canonicalId;
			};
			const homeId = resolveScheduleTeam(home);
			const awayId = resolveScheduleTeam(away);
			const rawDate = match.start_time_datetime || match.start_time || match.startTime || '';
			const gameDate = String(rawDate).slice(0, 10);
			if (!gameDate) continue;
			const scheduledStart = nblLocalStartToUtc(rawDate, match.venue?.timezone);
			const id = `O${year}_${match.id}`;
			const status = String(match.match_status ?? match.matchStatus ?? match.status ?? '').toLowerCase();
			const isFinal = /^(complete|completed|final|finalized|closed)$/.test(status);
			const homeScore = match.home_score;
			const awayScore = match.away_score;
			const eventName = isInSeasonTournament
				? String(match.season?.name || match.season?.season_name || match.event_name || 'NBL Blitz')
				: null;
			includedMatches.set(id, {
				id, competition_id: 'nbl', season_id: String(year), game_date: gameDate,
				home_team_id: homeId, away_team_id: awayId,
				scheduled_start: scheduledStart,
				home_score: isFinal && homeScore !== null && homeScore !== undefined && homeScore !== '' && Number.isFinite(Number(homeScore)) ? Number(homeScore) : null,
				away_score: isFinal && awayScore !== null && awayScore !== undefined && awayScore !== '' && Number.isFinite(Number(awayScore)) ? Number(awayScore) : null,
				event_type: isInSeasonTournament ? 'in_season_tournament' : 'league_game',
				event_name: eventName, is_special_event: isInSeasonTournament ? 1 : 0,
				game_state: isFinal ? 'final' : /postponed/.test(status) ? 'postponed' : /cancel/.test(status) ? 'cancelled' : 'scheduled',
			});
		}
		if (includedMatches.size > 0) {
			catalogCompetitions.push({ id: 'nbl', name: 'National Basketball League', type: 'league' });
			const includedGameIds = new Set(includedMatches.keys());
			for (let index = allTeams.length - 1; index >= 0; index--) {
				const stat = allTeams[index];
				const sourceId = String(stat.game_id || '').replace(/^O\d{4}_/, '');
				const canonicalGameId = `O${year}_${sourceId}`;
				if (!includedGameIds.has(canonicalGameId)) {
					allTeams.splice(index, 1);
					continue;
				}
				stat.game_id = canonicalGameId;
				const knownTeamId = nblTeamNames.get(String(stat.team_name || '').toUpperCase());
				if (knownTeamId) stat.team_id = knownTeamId;
			}
			for (let index = allPlayers.length - 1; index >= 0; index--) {
				const stat = allPlayers[index];
				const sourceId = String(stat.game_id || '').replace(/^O\d{4}_/, '');
				const canonicalGameId = `O${year}_${sourceId}`;
				if (!includedGameIds.has(canonicalGameId)) {
					allPlayers.splice(index, 1);
					continue;
				}
				stat.game_id = canonicalGameId;
				const knownTeamId = nblTeamNames.get(String(stat.team_id || '').toUpperCase());
				if (knownTeamId) stat.team_id = knownTeamId;
			}
		}
		if (includedMatches.size === 0) {
			// Degraded catalog recovery for historical/test runs that have boxscores but no
			// official schedule cache. These rows are limited to completed raw games.
			console.warn(`⚠️ NBL official schedule cache is unavailable for ${year}; deriving catalog rows from completed boxscores only.`);
			for (const gameId of new Set(allTeams.map(team => String(team.game_id)))) {
				const gameTeams = allTeams.filter(team => String(team.game_id) === gameId);
				if (gameTeams.length !== 2) continue;
				let rawGame;
				try {
					rawGame = JSON.parse(await fs.readFile(path.join(rawDir, `${gameId}.json`), 'utf8'));
				} catch {
					continue;
				}
				const gameDate = String(rawGame.gameDate || rawGame.gameDateTimeUTC || '').slice(0, 10);
				if (!gameDate) continue;
				const canonicalGameId = gameId.startsWith(`O${year}_`) ? gameId : `O${year}_${gameId.replace(/^.*_/, '')}`;
				for (const player of allPlayers) {
					if (String(player.game_id) === gameId) player.game_id = canonicalGameId;
				}
				for (const team of gameTeams) {
					const teamId = String(team.team_id);
					catalogTeams.set(teamId, { id: teamId, canonical_name: team.team_name, country_code: 'AU', primary_domestic_league_id: 'nbl' });
					for (const alias of [team.team_name, team.team_abbreviation]) {
						if (alias) catalogAliases.set(String(alias), { alias: String(alias), team_id: teamId });
					}
					team.game_id = canonicalGameId;
				}
				const resolveFallbackTeam = (name) => nblMappings[String(name || '').toUpperCase()] || String(name || '').toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');
				const homeId = resolveFallbackTeam(rawGame.homeTeam?.teamName || gameTeams[0].team_name);
				const awayId = resolveFallbackTeam(rawGame.awayTeam?.teamName || gameTeams[1].team_name);
				const status = String(rawGame.status || rawGame.gameStatus || '').toLowerCase();
				const hasScore = Number.isFinite(Number(rawGame.homeTeam?.score)) && Number.isFinite(Number(rawGame.awayTeam?.score));
				includedMatches.set(canonicalGameId, {
					id: canonicalGameId, competition_id: 'nbl', season_id: String(year), game_date: gameDate,
					home_team_id: homeId, away_team_id: awayId,
					home_score: /final|complete|closed/.test(status) || hasScore ? Number(rawGame.homeTeam.score) : null,
					away_score: /final|complete|closed/.test(status) || hasScore ? Number(rawGame.awayTeam.score) : null,
					event_type: 'league_game', event_name: null, is_special_event: 0,
					game_state: /final|complete|closed/.test(status) || hasScore ? 'final' : 'scheduled',
				});
			}
			if (includedMatches.size > 0) catalogCompetitions.push({ id: 'nbl', name: 'National Basketball League', type: 'league' });
		}
		for (const player of allPlayers) {
			if (!player.player_id) continue;
			catalogPlayers.set(String(player.player_id), {
				id: String(player.player_id), canonical_name: String(player.player_name || player.player_id),
				normalized_name: String(player.normalized_name || BaseNormalizer.normalizeName(player.player_name || player.player_id)),
			});
		}
		catalogGames.push(...includedMatches.values());
		result.competitions = catalogCompetitions;
		result.catalog_teams = [...catalogTeams.values()];
		result.team_aliases = [...catalogAliases.values()];
		result.catalog_players = [...catalogPlayers.values()];
		result.games = catalogGames;
	}

	// Apply generic system game score overrides if present
	try {
		const overridesPath = path.resolve('config', `${league}_overrides.json`);
		const overridesContent = await fs.readFile(overridesPath, 'utf8');
		const overrides = JSON.parse(overridesContent);
		console.log(`🔧 Applying game score overrides from ${overridesPath}...`);
		for (const team of result.teams) {
			const gameOverride = overrides[team.game_id];
			if (gameOverride && gameOverride[team.team_id] !== undefined) {
				console.log(`🔧 Overriding team ${team.team_id} score in game ${team.game_id} to ${gameOverride[team.team_id]}`);
				team.pts = Number(gameOverride[team.team_id]);
			}
		}
	} catch (e) {
		// Ignore if file doesn't exist or is unparseable
	}

	// Cache the transformed data to disk
	const cacheDir = path.resolve(outputDirectory, league, String(year));
	await fs.mkdir(cacheDir, { recursive: true });
	const cachePath = path.join(cacheDir, 'transformed.json');
	await fs.writeFile(cachePath, JSON.stringify(result, null, 2), 'utf8');

	console.log(`💾 Transformed output cached to ${cachePath}`);
	console.log(`✅ Stage 2 [TRANSFORM] complete. Produced ${allPlayers.length} player rows and ${allTeams.length} team rows.\n`);

	return result;
}

/** Convert a provider-local wall time to an unambiguous UTC instant using its venue timezone. */
function nblLocalStartToUtc(value, timeZone) {
	if (!timeZone || typeof value !== 'string') return null;
	const match = value.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
	if (!match) return null;
	const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] || 0));
	let utc = target;
	const formatter = new Intl.DateTimeFormat('en-CA', {
		timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
		hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
	});
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			const fields = Object.fromEntries(formatter.formatToParts(new Date(utc)).map(part => [part.type, part.value]));
			const represented = Date.UTC(Number(fields.year), Number(fields.month) - 1, Number(fields.day), Number(fields.hour), Number(fields.minute), Number(fields.second));
			utc -= represented - utc - (target - utc);
		}
		return new Date(utc).toISOString();
	} catch {
		return null;
	}
}
