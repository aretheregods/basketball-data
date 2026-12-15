import fs from 'fs/promises';
import fsSync from 'node:fs';
import path from 'path';
import child_process from 'child_process';
import { createHash } from 'node:crypto';
import { initDatabase } from './3-load.mjs';
import { isEuropeanLeague, resolveLeagueForCompetition } from '../db/europe_league_registry.mjs';
import { buildImportBatch } from './import-batch.mjs';
import { validateImportChunkV1, validateImportManifestV1 } from '../../../cloudflare/packages/contracts/src/import.ts';
import { buildScheduleCatalogSync, readScheduleCatalog, readScheduleSourceMetadata, resolveD1DatabaseName } from './schedule-catalog-sync.mjs';

/**
 * @description Escapes any unsafe characters in a value for raw SQL insertion.
 * @param {any} val - The value to escape
 * @returns {string|number} - The escaped string, number, or 'NULL'
 */
function escapeSqlValue(val) {
	if (val === null || val === undefined) {
		return 'NULL';
	}
	if (typeof val === 'number') {
		return val;
	}
	if (typeof val === 'boolean') {
		return val ? 1 : 0;
	}
	// Escape single quotes for SQLite
	return `'${String(val).replace(/'/g, "''")}'`;
}

/**
 * @description Generates INSERT OR REPLACE SQL statements for a given collection.
 * @param {string} tableName - The name of the database table
 * @param {Record<string, any>[]} rows - The array of rows to format
 * @returns {string[]} - The generated SQL insert/replace statements
 */
function generateInsertStatements(tableName, rows) {
	const sqlLines = [];
	for (const row of rows) {
		// Filter out 'synced' column for production DB sync
		// Provider-specific JSON belongs in immutable stat observations, not the fixed D1 projection schema.
		const cols = Object.keys(row).filter(k => k !== 'synced' && !(tableName === 'team_game_stats' && k === 'provider_metrics'));
		const vals = cols.map(c => escapeSqlValue(row[c]));
		sqlLines.push(`INSERT OR REPLACE INTO ${tableName} (${cols.join(', ')}) VALUES (${vals.join(', ')});`);
	}
	return sqlLines;
}

/** Apply a checked Stage 4 manifest through the shared observation-aware importer. */
function runImportBatch(manifestPath, workspaceRoot, { remote = false, configPath, persistTo } = {}) {
	return new Promise((resolve, reject) => {
		const importer = path.join(workspaceRoot, 'cloudflare/scripts/apply_import_batch.mjs');
		const args = [importer, manifestPath];
		if (remote) args.push('--remote');
		if (configPath) args.push('--config', configPath);
		if (!remote && persistTo) args.push('--persist-to', path.resolve(persistTo));
		const childPath = [path.dirname(process.execPath), path.join(workspaceRoot, 'node_modules', '.bin'), process.env.PATH]
			.filter(Boolean).join(path.delimiter);
		console.log(`📦 Applying checked import bundle ${remote ? 'to remote' : 'locally'}: ${path.relative(workspaceRoot, manifestPath)}`);
		const child = child_process.spawn(process.execPath, args, {
			cwd: workspaceRoot,
			shell: false,
			env: { ...process.env, PATH: childPath },
			stdio: 'pipe',
		});
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (data) => { stdout += data.toString(); });
		child.stderr.on('data', (data) => { stderr += data.toString(); });
		child.on('close', (code) => {
			if (code !== 0) {
				const detail = (stderr.trim() || stdout.trim() || `Exit code ${code}`).slice(-4000);
				reject(new Error(`${remote ? 'Remote' : 'Local'} import-batch application failed: ${detail}`));
				return;
			}
			try {
				const summary = JSON.parse(stdout.trim().split('\n').at(-1));
				// A quota stop leaves the import ledger at `partial` with committed chunks
				// receipted. The bundle is preserved so the next sync resumes from those
				// receipts instead of rebuilding (and half-applying) a new import.
				if (summary.remainingChunks > 0) {
					reject(new Error(`Import ${summary.importId ?? '(unknown)'} stopped with ${summary.remainingChunks} of ${summary.expectedChunks ?? '?'} chunk(s) unapplied; the publish bundle is preserved and the next sync resumes from committed receipts.`));
					return;
				}
				if (summary.status !== 'complete' || summary.rejectedRows !== 0) {
					reject(new Error(`Import is not complete: ${JSON.stringify(summary)}`));
					return;
				}
				console.log(`✅ Import ${summary.importId} ${summary.status} (${summary.targetMode ?? (remote ? 'remote' : 'local')}): ${summary.acceptedRows} rows accepted, ${summary.rejectedRows} rejected.`);
				if (stderr.trim()) console.warn(stderr.trim().slice(-2000));
				resolve();
			} catch (error) {
				reject(new Error(`Local importer returned an invalid summary: ${String(error)}\n${stdout.slice(-2000)}`));
			}
		});
		child.on('error', reject);
	});
}

/**
 * @description Resolves the stable, content-addressed publish bundle directory for one
 * league/season/target/mode. Reusing the same path keeps the manifest id (a hash of the
 * bundle content) and the chunk files stable across retries, so a publisher that stopped
 * on a D1 write limit resumes from its committed receipts instead of starting over.
 * @param {string} tempDirectory - Base temporary directory.
 * @param {string} leagueId - ETL league identifier.
 * @param {string|number} year - Season year.
 * @param {string} databaseName - Target D1 database name.
 * @param {'remote'|'local'|'artifact'} mode - Publish target mode.
 * @returns {string} Absolute bundle directory.
 */
function resolvePublishDirectory(tempDirectory, leagueId, year, databaseName, mode) {
	return path.resolve(tempDirectory, 'publish', leagueId, String(year), databaseName, mode);
}

/**
 * @description Reads the recorded publish state for a bundle directory.
 * @param {string} publishDirectory - Bundle directory.
 * @returns {Promise<{importId?: string, status?: string, [key: string]: unknown}|null>} Recorded state or null.
 */
async function readPublishState(publishDirectory) {
	try {
		return JSON.parse(await fs.readFile(path.join(publishDirectory, 'publish-state.json'), 'utf8'));
	} catch (error) {
		if (error.code === 'ENOENT') return null;
		throw error;
	}
}

/**
 * @description Persists the publish state so an interrupted apply is visible to the next run.
 * @param {string} publishDirectory - Bundle directory.
 * @param {Record<string, unknown>} state - State to record.
 * @returns {Promise<void>}
 */
async function writePublishState(publishDirectory, state) {
	await fs.mkdir(publishDirectory, { recursive: true });
	await fs.writeFile(path.join(publishDirectory, 'publish-state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/**
 * @description Confirms a preserved bundle is still intact (manifest plus every chunk
 * byte and hash) before it is replayed against the target.
 * @param {string} publishDirectory - Bundle directory.
 * @param {string} manifestPath - Manifest inside the bundle.
 * @returns {Promise<boolean>} Whether the bundle can be resumed safely.
 */
async function verifyPublishBundle(publishDirectory, manifestPath) {
	try {
		const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
		const batch = manifest.importBatch ?? manifest;
		const bundleRoot = path.resolve(publishDirectory);
		for (const descriptor of batch.chunks ?? []) {
			const chunkPath = path.resolve(bundleRoot, descriptor.file);
			if (!chunkPath.startsWith(`${bundleRoot}${path.sep}`)) return false;
			const bytes = await fs.readFile(chunkPath);
			if (bytes.byteLength !== descriptor.byteLength) return false;
			if (createHash('sha256').update(bytes).digest('hex') !== descriptor.sha256) return false;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * @description Exports unsynced rows (or all season stats for a backfill) to a checksummed artifact, then optionally applies it to one explicit D1 target.
 * @param {string} leagueId - The league identifier
 * @param {string|number} year - The season year
 * @param {{databaseName?: string, remote?: boolean, local?: boolean, fullRefresh?: boolean, scoresOnly?: boolean, workerConfig?: string, workspaceRoot?: string, databaseDirectory?: string, tempDirectory?: string}} options - Target and staging options
 * @returns {Promise<{players: number, teams: number, catalog?: number, artifactPath?: string, manifestPath?: string}>} Export/apply summary
 * @throws {Error} - If sync fails
 */
async function syncSingleLeague(leagueId, year, options) {
	if ((options.remote === true || options.local === true) && !hasExplicitD1Target(leagueId, options)) {
		throw new Error(`No dedicated D1 target is registered for "${leagueId}"; refusing to apply to the legacy fallback database.`);
	}
	const dbName = resolveD1DatabaseName(leagueId, options.databaseName);
	const remote = options.remote === true;
	const local = options.local === true;
	if (remote && local) throw new Error('Stage 4 accepts only one target: choose local or remote.');
	const workspaceRoot = options.workspaceRoot || path.resolve(process.cwd(), '..');

	const publishMode = remote ? 'remote' : local ? 'local' : 'artifact';
	console.log(`🚀 Starting Stage 4 [SYNC] for ${leagueId.toUpperCase()} - ${year} → ${dbName}`);

	// A previous run may have stopped on a D1 write limit after committing some chunks.
	// Finish that exact import first (resuming from its committed receipts), so a quota
	// stop can never leave a half-applied import behind as the only record of the publish.
	const publishDirectory = resolvePublishDirectory(options.tempDirectory || 'data/temp', leagueId, year, dbName, publishMode);
	if (publishMode !== 'artifact') {
		const previousState = await readPublishState(publishDirectory);
		if (previousState && previousState.status !== 'complete' && previousState.status !== 'abandoned') {
			const previousManifestPath = path.join(publishDirectory, 'manifest.json');
			if (await verifyPublishBundle(publishDirectory, previousManifestPath)) {
				console.log(`↩️ Resuming incomplete publish ${previousState.importId ?? '(unknown)'} for ${leagueId.toUpperCase()} - ${year}.`);
				if (local) {
					await runImportBatch(previousManifestPath, workspaceRoot, { persistTo: options.persistTo });
				} else {
					const previousConfigPath = options.workerConfig || await resolveWorkerConfig(leagueId, workspaceRoot);
					await runImportBatch(previousManifestPath, workspaceRoot, { remote: true, configPath: previousConfigPath });
				}
				await writePublishState(publishDirectory, { ...previousState, status: 'complete', updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
				console.log(`✅ Resumed publish complete; assembling a fresh delta for rows still unsynced.`);
			} else {
				console.warn(`⚠️ Preserved publish bundle for ${leagueId.toUpperCase()} - ${year} no longer matches its manifest; starting a new bundle.`);
				await writePublishState(publishDirectory, { ...previousState, status: 'abandoned', updatedAt: new Date().toISOString() });
			}
		}
	}

	const databasePath = path.resolve(options.databaseDirectory || 'data/SQL', `${leagueId.toUpperCase()}.sqlite`);
	console.log(`💾 Querying local staging database [${databasePath}] for ${options.fullRefresh ? 'full season rows' : 'unsynced rows'}...`);
	const catalogDbLeague = isEuropeanLeague(leagueId) || leagueId.toLowerCase() === 'wnba' ? leagueId : '';
	const db = await initDatabase(leagueId, catalogDbLeague, options.databaseDirectory);

	let playersToSync = [];
	let teamsToSync = [];
	let pbpArchives = [];
	let pbpEvents = [];
	let pbpStints = [];
	let pbpPeriodRows = [];

	// Scores-only publishes the schedule/game rows and leaves the season's stat and PBP
	// tables alone. The intraday refresh needs exactly that: a slate is read from `games`,
	// and re-sending a whole season of box-score rows on every two-hour run is what the D1
	// write budget cannot pay for. The daily run still publishes the stats.
	const scoresOnly = options.scoresOnly === true;
	try {
		const syncStateFilter = options.fullRefresh ? '' : ' AND synced = 0';
		if (!scoresOnly) {
			playersToSync = db.prepare(`SELECT * FROM player_game_stats WHERE league = ? AND season = ?${syncStateFilter}`)
				.all(leagueId, String(year));

			teamsToSync = db.prepare(`SELECT * FROM team_game_stats WHERE league = ? AND season = ?${syncStateFilter}`)
				.all(leagueId, String(year));
		}
		// Each accepted league is synchronized from its own SQLite database, so the
		// season key is the safe scope even when competition IDs use provider aliases.
		const seasonKeys = [...new Set([String(year), `${leagueId.toUpperCase()}${year}`])];
		const gameIds = db.prepare(`SELECT id FROM games WHERE season_id IN (${seasonKeys.map(() => '?').join(',')})`)
			.all(...seasonKeys).map((row) => String(row.id));
		const canonicalGameIds = new Set(gameIds);
		if (!scoresOnly && gameIds.length) {
			const placeholders = gameIds.map(() => '?').join(',');
			pbpEvents = db.prepare(`SELECT e.event_id,e.game_id,ROW_NUMBER() OVER (PARTITION BY e.game_id ORDER BY e.period,e.seconds_remaining DESC,e.event_id) AS sequence,
				e.period,e.clock,e.seconds_remaining,e.game_seconds_remaining,e.event_type,e.sub_type,e.team_id,e.player_id,e.secondary_player_id,e.description,
				e.home_score,e.away_score,e.loc_x,e.loc_y,e.shot_distance,e.is_scoring_play
				FROM game_play_by_play e WHERE e.game_id IN (${placeholders}) ORDER BY e.game_id,e.period,e.seconds_remaining DESC,e.event_id`).all(...gameIds);
			pbpStints = db.prepare(`SELECT stint_id,game_id,period,start_clock,end_clock,duration_seconds,home_lineup_hash,away_lineup_hash,home_pts,away_pts,possessions
				FROM game_stints WHERE game_id IN (${placeholders}) ORDER BY game_id,period,stint_id`).all(...gameIds);
			const eventsByGame = new Map();
			for (const event of pbpEvents) {
				if (!eventsByGame.has(event.game_id)) eventsByGame.set(event.game_id, []);
				eventsByGame.get(event.game_id).push(event);
			}
			// Stint sequence follows the API order: period, then start clock descending, then
			// stint id. The archive count is the number of stints in that game.
			const clockSeconds = (clock) => {
				const [minutes, seconds] = String(clock ?? '0:00').split(':').map(Number);
				return (Number.isFinite(minutes) ? minutes : 0) * 60 + (Number.isFinite(seconds) ? seconds : 0);
			};
			const stintsByGameRaw = new Map();
			for (const stint of pbpStints) {
				if (!stintsByGameRaw.has(stint.game_id)) stintsByGameRaw.set(stint.game_id, []);
				stintsByGameRaw.get(stint.game_id).push(stint);
			}
			const stintsByGame = new Map();
			for (const [gameId, stints] of stintsByGameRaw) {
				const ordered = [...stints].sort((left, right) =>
					Number(left.period) - Number(right.period)
					|| clockSeconds(right.start_clock) - clockSeconds(left.start_clock)
					|| (String(left.stint_id) < String(right.stint_id) ? -1 : String(left.stint_id) > String(right.stint_id) ? 1 : 0));
				stintsByGame.set(gameId, ordered.map((stint, index) => ({ ...stint, sequence: index + 1 })));
			}
			pbpArchives = [...eventsByGame.entries()].map(([gameId, events]) => ({
				game_id: gameId, source: 'basketball-data normalized archive', transform_version: 'stage2-v1',
				completeness: 'detailed', event_count: events.length,
				stint_count: (stintsByGame.get(gameId) ?? []).length,
				event_sha256: createHash('sha256').update(JSON.stringify(events)).digest('hex'),
			}));
			// One JSON document per game period, split into deterministic 100-event parts so
			// each part stays under the D1 statement limit. Stints ride on part 0.
			const periodEventDoc = (event) => ({
				sequence: event.sequence, event_id: event.event_id, period: event.period, clock: event.clock,
				seconds_remaining: event.seconds_remaining, game_seconds_remaining: event.game_seconds_remaining,
				event_type: event.event_type, sub_type: event.sub_type, team_id: event.team_id,
				player_id: event.player_id, secondary_player_id: event.secondary_player_id,
				description: event.description, home_score: event.home_score, away_score: event.away_score,
				loc_x: event.loc_x, loc_y: event.loc_y, shot_distance: event.shot_distance,
				is_scoring_play: event.is_scoring_play,
			});
			const periodStintDoc = (stint) => ({
				sequence: stint.sequence, stint_id: stint.stint_id, period: stint.period,
				start_clock: stint.start_clock, end_clock: stint.end_clock,
				duration_seconds: stint.duration_seconds, home_lineup_hash: stint.home_lineup_hash,
				away_lineup_hash: stint.away_lineup_hash, home_pts: stint.home_pts,
				away_pts: stint.away_pts, possessions: stint.possessions,
			});
			for (const [gameId, events] of eventsByGame) {
				const eventsByPeriod = new Map();
				for (const event of events) {
					if (!eventsByPeriod.has(event.period)) eventsByPeriod.set(event.period, []);
					eventsByPeriod.get(event.period).push(event);
				}
				const stintsByPeriod = new Map();
				for (const stint of stintsByGame.get(gameId) ?? []) {
					if (!stintsByPeriod.has(stint.period)) stintsByPeriod.set(stint.period, []);
					stintsByPeriod.get(stint.period).push(stint);
				}
				const periods = [...new Set([...eventsByPeriod.keys(), ...stintsByPeriod.keys()])]
					.sort((left, right) => Number(left) - Number(right));
				for (const period of periods) {
					const docs = (eventsByPeriod.get(period) ?? []).map(periodEventDoc);
					const stints = (stintsByPeriod.get(period) ?? []).map(periodStintDoc);
					if (docs.length === 0 && stints.length === 0) continue;
					const partCount = Math.max(1, Math.ceil(docs.length / 100));
					for (let part = 0; part < partCount; part++) {
						const partEvents = docs.slice(part * 100, (part + 1) * 100);
						const partStints = part === 0 ? stints : [];
						pbpPeriodRows.push({
							game_id: gameId, period, part,
							events_json: JSON.stringify(partEvents),
							stints_json: part === 0 ? JSON.stringify(partStints) : '[]',
							event_count: partEvents.length,
							stint_count: partStints.length,
							first_sequence: partEvents[0]?.sequence ?? partStints[0]?.sequence ?? null,
							last_sequence: partEvents[partEvents.length - 1]?.sequence ?? partStints[partStints.length - 1]?.sequence ?? null,
						});
					}
				}
			}
			const transformLeague = options.transformLeague || leagueId;
			const requestedComps = String(options.competitions || options.competition || 'all').toLowerCase();
			const cacheKey = requestedComps && requestedComps !== 'all' ? requestedComps.replaceAll(',', '_') : 'all';
			// Resolved from an injectable root so a test cannot pick up the repository's real
			// play-by-play archive just because the fixture game id happens to exist there.
			const transformedRoot = options.transformedRoot || path.resolve('data/transformed');
			const pbpCachePath = path.resolve(transformedRoot, transformLeague, 'pbp', cacheKey, String(year), 'transformed.json');
			try {
				const transformedArchive = JSON.parse(await fs.readFile(pbpCachePath, 'utf8'));
				const archiveBelongsToLeague = (archive) => {
					const competition = String(archive.competition_id || '').toLowerCase();
					if (competition) return resolveLeagueForCompetition(competition) === leagueId;
					// Backward compatibility for pre-scope archives without competition_id.
					const prefix = String(archive.game_id || '').trim()[0]?.toUpperCase();
					return ({ E: 'euroleague', U: 'eurocup', B: 'bcl', A: 'acb', L: 'lnb', I: 'lba', G: 'gbl', D: 'bbl', K: 'lkl', V: 'aba', N: 'bnxt', F: 'korisliiga' })[prefix] === leagueId;
				};
				const scopedArchives = (transformedArchive.archives || []).filter((archive) => canonicalGameIds.has(String(archive.game_id)) && archiveBelongsToLeague(archive));
				const metadataByGame = new Map(scopedArchives.map((archive) => [archive.game_id, archive]));
				const byGame = new Map(pbpArchives.map((archive) => {
					const metadata = metadataByGame.get(archive.game_id);
					if (!metadata) return [archive.game_id, archive];
					// competition_id scopes ETL routing but is not a persisted D1 archive column.
					const { competition_id: _competitionId, ...apiMetadata } = metadata;
					return [archive.game_id, { ...apiMetadata, event_count: archive.event_count, stint_count: archive.stint_count, event_sha256: archive.event_sha256 }];
				}));
				for (const archive of scopedArchives) {
					if (!byGame.has(archive.game_id)) {
						const { competition_id: _competitionId, ...apiArchive } = archive;
						byGame.set(archive.game_id, apiArchive);
					}
				}
				pbpArchives = [...byGame.values()];
			} catch (error) {
				if (error.code !== 'ENOENT') throw error;
			}
		}
	} catch (error) {
		console.warn(`⚠️ Failed to query local database. Have you run the load stage first? ${error.message}`);
		db.destroy();
		return { players: 0, teams: 0 };
	}

	const localCatalog = readScheduleCatalog(db, year, leagueId, options.scheduleRoot || process.cwd());
	const catalogSync = localCatalog.available ? buildScheduleCatalogSync(localCatalog) : null;
	const catalogRows = catalogSync?.counts.games ?? 0;
	if (playersToSync.length === 0 && teamsToSync.length === 0 && catalogRows === 0 && pbpArchives.length === 0 && pbpEvents.length === 0 && pbpStints.length === 0) {
		console.log(`✅ No unsynced stats or schedule catalog rows found for ${leagueId.toUpperCase()} - ${year}.\n`);
		db.destroy();
		return { players: 0, teams: 0 };
	}

	console.log(`📦 Found ${playersToSync.length} unsynced players, ${teamsToSync.length} unsynced team stats, ${catalogRows} schedule games, ${pbpArchives.length} PBP archive dispositions, ${pbpEvents.length} PBP events, and ${pbpStints.length} stints.`);
	if (scoresOnly) console.log('🎯 Scores-only publish: schedule and game rows only; stats and PBP are left to the daily refresh.');
	if (catalogSync) {
		console.log(`🗂️ Schedule catalog ${catalogSync.sourceVersion.slice(0, 12)}: ${catalogSync.counts.competitions} competitions, ${catalogSync.counts.teams} teams, ${catalogSync.counts.games} games, ${catalogSync.counts.skippedGames} skipped for unresolved team IDs.`);
		const sourceMetadata = readScheduleSourceMetadata(leagueId, year);
		if (sourceMetadata) {
			console.log(`🧾 Schedule source ${sourceMetadata.file}: timestamp=${sourceMetadata.sourceTimestamp ?? 'unavailable'}, providerVersion=${sourceMetadata.providerVersion ?? 'unavailable'}.`);
		}
	}

	// Create temp SQL file
	const tempDir = path.resolve(options.tempDirectory || 'data/temp');
	await fs.mkdir(publishDirectory, { recursive: true });
	// Stable file names: the manifest id hashes the bundle content, so retrying with the
	// same rows reproduces the same import and the importer applies only unreceipted chunks.
	const tempFilePath = path.join(publishDirectory, 'delta.sql');

	const playerStatements = generateInsertStatements('player_game_stats', playersToSync);
	const teamStatements = generateInsertStatements('team_game_stats', teamsToSync);
	const catalogStatements = catalogSync?.sql ? [catalogSync.sql] : [];
	const sqlContent = [...catalogStatements, ...playerStatements, ...teamStatements].join('\n');

	await fs.writeFile(tempFilePath, sqlContent, 'utf8');
	console.log(`💾 Delta SQL file written to ${tempFilePath}`);
	const manifestPath = path.join(publishDirectory, 'manifest.json');
	const importDirectoryName = 'chunks';
	const importBatch = buildImportBatch({
		leagueId,
		season: year,
		sourceVersion: catalogSync?.sourceVersion ?? null,
		transformVersion: 'stage2-v1',
		snapshotMode: options.fullRefresh ? 'complete' : 'delta',
		target: { service: await resolveWorkerService(leagueId, workspaceRoot), databaseName: dbName },
		filePrefix: importDirectoryName,
		groups: {
			competitions: catalogSync?.records?.competitions ?? [],
			teams: catalogSync?.records?.teams ?? [],
			games: catalogSync?.records?.games ?? [],
			team_game_stats: teamsToSync,
			player_game_stats: playersToSync,
			historical_pbp_archives: pbpArchives,
			historical_pbp_periods: pbpPeriodRows,
		},
	});
	const importIssues = validateImportManifestV1(importBatch.manifest);
	if (importIssues.length) throw new Error(`Generated import manifest is invalid: ${JSON.stringify(importIssues)}`);
	const importDirectory = path.join(publishDirectory, importDirectoryName);
	// Drop stale chunks so a rebuilt bundle can never reference files from an older one.
	await fs.rm(importDirectory, { recursive: true, force: true });
	await fs.mkdir(importDirectory, { recursive: true });
	for (const chunkFile of importBatch.chunks) {
		const outputPath = path.resolve(publishDirectory, chunkFile.file);
		if (!outputPath.startsWith(`${importDirectory}${path.sep}`)) throw new Error(`Import chunk path escapes its bundle: ${chunkFile.file}`);
		const chunk = JSON.parse(chunkFile.content);
		const descriptor = importBatch.manifest.chunks.find((item) => item.file === chunkFile.file);
		if (!descriptor) throw new Error(`Generated import chunk has no manifest descriptor: ${chunkFile.file}`);
		const chunkIssues = validateImportChunkV1(chunk, importBatch.manifest, descriptor);
		if (chunkIssues.length) throw new Error(`Generated import chunk is invalid: ${JSON.stringify(chunkIssues)}`);
		await fs.mkdir(path.dirname(outputPath), { recursive: true });
		await fs.writeFile(outputPath, chunkFile.content, 'utf8');
	}
	const manifest = {
		manifestVersion: 1,
		leagueId,
		season: String(year),
		databaseName: dbName,
		generatedAt: new Date().toISOString(),
		artifact: path.basename(tempFilePath),
		artifactSha256: createHash('sha256').update(sqlContent).digest('hex'),
		sourceVersion: catalogSync?.sourceVersion ?? null,
		counts: {
			competitions: catalogSync?.counts.competitions ?? 0,
			teams: catalogSync?.counts.teams ?? teamsToSync.length,
			games: catalogSync?.counts.games ?? 0,
			players: playersToSync.length,
			teamStats: teamsToSync.length,
			skippedGames: catalogSync?.counts.skippedGames ?? 0,
		},
		importBatch: importBatch.manifest,
		targetMode: remote ? 'remote' : local ? 'local' : 'artifact_only',
	};
	await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
	console.log(`🧾 Import manifest written to ${manifestPath}`);
	if (publishMode !== 'artifact') {
		await writePublishState(publishDirectory, {
			leagueId,
			season: String(year),
			databaseName: dbName,
			mode: publishMode,
			importId: importBatch.manifest.importId,
			manifestFile: path.basename(manifestPath),
			expectedChunks: importBatch.manifest.chunks.length,
			status: 'pending',
			updatedAt: new Date().toISOString(),
		});
	}

	if (!remote && !local) {
		console.log(`📦 [ARTIFACT ONLY] No D1 write was performed. Review the SQL and manifest before applying.`);
		db.destroy();
		return { players: playersToSync.length, teams: teamsToSync.length, catalog: catalogRows, artifactPath: tempFilePath, manifestPath };
	}

	try {
		const configPath = options.workerConfig || await resolveWorkerConfig(leagueId, workspaceRoot);
		if (local) {
			await runImportBatch(manifestPath, workspaceRoot, { persistTo: options.persistTo });
			await writePublishState(publishDirectory, { ...(await readPublishState(publishDirectory)), status: 'complete', updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
			console.log(`✅ Local D1 import complete. Source rows remain eligible for later remote sync.`);
			return { players: playersToSync.length, teams: teamsToSync.length, catalog: catalogRows, artifactPath: tempFilePath, manifestPath };
		}
		await runImportBatch(manifestPath, workspaceRoot, { remote: true, configPath });
		await writePublishState(publishDirectory, { ...(await readPublishState(publishDirectory)), status: 'complete', updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() });

		// If successful, update synced flag to 1 locally
		console.log(`📝 Updating 'synced' flag to 1 in local staging database...`);

		db.exec('BEGIN TRANSACTION');
		try {
			if (playersToSync.length > 0) {
				db.prepare(`UPDATE player_game_stats SET synced = 1 WHERE league = ? AND season = ? AND synced = 0`)
					.run(leagueId, String(year));
			}
			if (teamsToSync.length > 0) {
				db.prepare(`UPDATE team_game_stats SET synced = 1 WHERE league = ? AND season = ? AND synced = 0`)
					.run(leagueId, String(year));
			}
			db.exec('COMMIT');
		} catch (trxError) {
			db.exec('ROLLBACK');
			throw trxError;
		}

		console.log(`✅ Stage 4 [SYNC] complete for ${leagueId.toUpperCase()} → ${dbName}.`);
		return { players: playersToSync.length, teams: teamsToSync.length, catalog: catalogRows };
	} catch (error) {
		console.error(`❌ Wrangler Sync Failure for ${leagueId.toUpperCase()}:`, error.message);
		console.warn(`⚠️ The publish bundle has been preserved at ${publishDirectory}; re-running the same sync resumes from its committed chunks.`);
		throw error;
	} finally {
		console.log(`🗃️ Retained SQL artifact and manifest for audit: ${tempFilePath}`);
		db.destroy();
	}
}

/**
 * @description Finds the owning Worker config from the checked-in league registry instead of guessing from a league slug.
 * @param {string} leagueId - ETL league identifier.
 * @param {string} workspaceRoot - Monorepo root.
 * @returns {Promise<string>} Registry-relative Wrangler config path.
 */
async function resolveWorkerConfig(leagueId, workspaceRoot) {
	const registryPath = path.join(workspaceRoot, 'cloudflare/packages/contracts/src/league-registry.json');
	const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
	const league = registry.find((entry) => entry.etlLeagueIds?.includes(leagueId));
	if (!league?.worker) throw new Error(`No Worker config is registered for ETL league "${leagueId}".`);
	return league.worker;
}

/**
 * @description Resolves the canonical service directory for an ETL league through the shared registry.
 * @param {string} leagueId - ETL league identifier.
 * @param {string} workspaceRoot - Monorepo root.
 * @returns {Promise<string>} Service directory slug used by import manifests.
 */
async function resolveWorkerService(leagueId, workspaceRoot) {
	const registryPath = path.join(workspaceRoot, 'cloudflare/packages/contracts/src/league-registry.json');
	const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
	const league = registry.find((entry) => entry.etlLeagueIds?.includes(leagueId));
	if (!league?.worker) throw new Error(`No Worker service is registered for ETL league "${leagueId}".`);
	return path.basename(path.dirname(league.worker));
}

/**
 * @description Resolves only API-supported European ETL keys for Stage 4, avoiding accidental writes of unrelated competitions to the fallback D1.
 * @param {string|string[]|undefined} competitions - Selected competition IDs or `all`.
 * @param {string} workspaceRoot - Monorepo root.
 * @returns {Promise<string[]>} Supported European ETL league IDs.
 */
export async function resolveSupportedEuropeanLeagueIds(competitions, workspaceRoot = path.resolve(process.cwd(), '..')) {
	const registryPath = path.join(workspaceRoot, 'cloudflare/packages/contracts/src/league-registry.json');
	const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
	const european = registry.filter((entry) => entry.etlRunner === 'europe');
	const requested = (Array.isArray(competitions) ? competitions : String(competitions || 'euroleague').split(','))
		.map((value) => String(value).toLowerCase().trim()).filter(Boolean);
	if (requested.includes('all')) return european.flatMap((entry) => entry.etlLeagueIds);
	const matches = european.filter((entry) => {
		const keys = [entry.code.toLowerCase(), ...entry.etlLeagueIds, ...entry.competitionIds].map((key) => key.toLowerCase());
		return requested.some((value) => keys.includes(value));
	});
	if (matches.length === 0) throw new Error(`No API-supported European league matches competitions: ${requested.join(', ')}.`);
	return [...new Set(matches.flatMap((entry) => entry.etlLeagueIds))];
}

/**
 * @description Rejects legacy fallback targets for any explicit D1 apply.
 * @param {string} leagueId - ETL league identifier.
 * @param {{databaseName?: string}} options - Stage 4 target options.
 * @returns {boolean} Whether a dedicated target or explicit override exists.
 */
function hasExplicitD1Target(leagueId, options) {
	if (options.databaseName || process.env.D1_DATABASE_NAME) return true;
	try {
		const targetsPath = path.resolve('config/d1_targets.json');
		const config = JSON.parse(fsSync.readFileSync(targetsPath, 'utf8'));
		// The registered map counts for whichever environment this run targets, so staging
		// publishes are not rejected as unregistered and do not fall through to the legacy DB.
		const environment = String(process.env.D1_TARGET_ENV ?? 'production').trim().toLowerCase();
		const map = environment === 'staging' ? config.staging : config.targets;
		return typeof map?.[String(leagueId).toLowerCase()] === 'string';
	} catch {
		return false;
	}
}

/**
 * @description Runs the Stage 4 export/apply stage. Artifact-only is the safe default; local and remote applies must be selected explicitly.
 *
 * For European leagues, syncs from each individual league database (euroleague.sqlite, acb.sqlite, etc.).
 *
 * @param {string} league - The lowercase league identifier (e.g., 'wnba')
 * @param {string|number} year - The season year (e.g., '2023')
 * @param {Object} [options] - Optional configurations
 * @param {string} [options.databaseName] - Explicit Cloudflare D1 database override; otherwise resolve per league
 * @param {boolean} [options.artifactOnly=true] - Generate the delta file without Wrangler (safe default)
 * @param {boolean} [options.remote=false] - Explicitly execute Wrangler against remote D1
 * @param {boolean} [options.local=false] - Explicitly execute Wrangler against local D1
 * @param {boolean} [options.scoresOnly=false] - Publish schedule/game rows only; skip stat and PBP rows
 * @param {string} [options.workerConfig] - Worker Wrangler config path relative to workspace root
 * @param {string} [options.workspaceRoot] - Monorepo root; defaults to parent of ETL repository
 * @param {string} [options.databaseDirectory] - Local SQLite staging database directory override
 * @param {string} [options.tempDirectory] - SQL delta output directory override
 * @param {string|string[]} [options.competitions] - European competitions to include; defaults to EuroLeague, `all` means all supported European services
 * @returns {Promise<void>}
 * @throws {Error} - If database queries or Wrangler sync fail
 */
export async function syncStage(league, year, options = {}) {
	const remote = options.remote === true;
	const local = options.local === true;
	if (remote && local) throw new Error('Stage 4 accepts only one target: choose local or remote.');

	// ------------------------------------------------------------
	// EUROPE LEAGUE SPLIT SYNC
	// ------------------------------------------------------------
	if (league.toLowerCase().startsWith('europe')) {
		console.log(`🌍 Detected European league. Resolving supported competition targets...`);

		const leagueIds = await resolveSupportedEuropeanLeagueIds(options.competitions, options.workspaceRoot);
		let totalPlayers = 0;
		let totalTeams = 0;
		const failures = [];

		for (const leagueId of leagueIds) {
			try {
				const result = await syncSingleLeague(leagueId, year, { ...options, transformLeague: league, remote, local });
				totalPlayers += result.players;
				totalTeams += result.teams;
			} catch (error) {
				// Keep syncing the remaining competitions, but never report the split as complete
				// when one target stopped early: the caller must see the failure and resume it.
				console.error(`❌ Sync failed for ${leagueId.toUpperCase()}:`, error.message);
				failures.push(`${leagueId.toUpperCase()}: ${error.message}`);
			}
		}

		if (failures.length) {
			throw new Error(`Stage 4 [SYNC] incomplete for ${failures.length} of ${leagueIds.length} competitions; re-run to resume the preserved bundles.\n${failures.join('\n')}`);
		}

		console.log(`✅ Stage 4 [SYNC] complete. Synced ${totalPlayers} players and ${totalTeams} teams across European databases.\n`);
		return;
	}

	// ------------------------------------------------------------
	// ORIGINAL SINGLE LEAGUE SYNC
	// ------------------------------------------------------------
	await syncSingleLeague(league, year, { ...options, remote, local });
}
