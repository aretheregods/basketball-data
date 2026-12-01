import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { AuditEngine } from './AuditEngine.mjs';
import { BaseNormalizer } from '../utils/BaseNormalizer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../../');

const PORT = process.env.PORT || 3000;

/**
 * @description Helper to parse JSON request body from an incoming stream.
 * @param {import('http').IncomingMessage} req - The request object
 * @returns {Promise<any>} Mapped JSON object
 */
function parseJsonBody(req) {
	return new Promise((resolve, reject) => {
		let body = '';
		req.on('data', chunk => {
			body += chunk;
		});
		req.on('end', () => {
			try {
				resolve(body ? JSON.parse(body) : {});
			} catch (err) {
				reject(err);
			}
		});
	});
}

/**
 * @description Native Node HTTP server for hosting the local health audit dashboard & JSON API.
 */
export function startServer(port = PORT, options = {}) {
	const projectRoot = options.projectRoot ?? PROJECT_ROOT;
	const dbDir = path.join(projectRoot, 'data/SQL');
	const unmappedPath = path.join(projectRoot, 'data/unmapped_entities.json');
	const spawnProcess = options.spawnProcess ?? spawn;
	const server = http.createServer(async (req, res) => {
		// Security: Restrict CORS to localhost to prevent external malicious websites from hitting local endpoints
		const origin = req.headers.origin || '';
		if (origin) {
			const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
			if (isLocalhost) {
				res.setHeader('Access-Control-Allow-Origin', origin);
			}
		}
		res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
		res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

		if (req.method === 'OPTIONS') {
			res.writeHead(204);
			return res.end();
		}

		// API: Audit Results
		if (req.url === '/api/audit' && req.method === 'GET') {
			const results = {
				databases: {},
				unmappedEntities: { teams: [], players: [] }
			};

			// 1. Scan and audit local SQLite databases
			if (fs.existsSync(dbDir)) {
				try {
					const files = fs.readdirSync(dbDir);
					for (const file of files) {
						if (file.endsWith('.sqlite')) {
							if (file.toLowerCase().includes('_test')) {
								continue;
							}
							const leagueKey = file.replace('.sqlite', '').toLowerCase();
							// Ignore the obsolete aggregate file if it remains in a user's local data directory.
							if (leagueKey === 'europe') continue;
							const dbPath = path.join(dbDir, file);
							try {
								const engine = new AuditEngine(dbPath);
								results.databases[leagueKey] = engine.runFullAudit();
							} catch (err) {
								console.error(`❌ Failed to audit database ${file}:`, err.message);
								results.databases[leagueKey] = { error: err.message };
							}
						}
					}
				} catch (err) {
					console.error('❌ Failed to read databases directory:', err.message);
				}
			}

			// 2. Fetch unmapped entities if any exist
			if (fs.existsSync(unmappedPath)) {
				try {
					const content = fs.readFileSync(unmappedPath, 'utf8');
					results.unmappedEntities = JSON.parse(content);
				} catch (err) {
					console.error('❌ Failed to parse unmapped entities file:', err.message);
				}
			}

			res.writeHead(200, { 'Content-Type': 'application/json' });
			return res.end(JSON.stringify(results, null, 2));
		}

		// API: Add Team Alias Mapping
		if (req.url === '/api/config/alias' && req.method === 'POST') {
			try {
				const { league, alias, teamId } = await parseJsonBody(req);
				if (!league || !alias || !teamId) {
					res.writeHead(400, { 'Content-Type': 'application/json' });
					return res.end(JSON.stringify({ error: 'Missing league, alias, or teamId in request body.' }));
				}

				const configPath = path.join(projectRoot, 'config', `${league.toLowerCase()}_team_mappings.json`);
				let mappings = {};

				if (fs.existsSync(configPath)) {
					const content = fs.readFileSync(configPath, 'utf8');
					mappings = JSON.parse(content);
				}

				mappings[alias.trim()] = teamId.trim();

				// Ensure parent directory exists
				fs.mkdirSync(path.dirname(configPath), { recursive: true });
				fs.writeFileSync(configPath, JSON.stringify(mappings, null, 2), 'utf8');

				console.log(`📝 Added team alias "${alias}" -> "${teamId}" for league "${league}" in mappings.`);

				res.writeHead(200, { 'Content-Type': 'application/json' });
				return res.end(JSON.stringify({ success: true, message: `Successfully mapped "${alias}" to "${teamId}".` }));
			} catch (err) {
				res.writeHead(500, { 'Content-Type': 'application/json' });
				return res.end(JSON.stringify({ error: err.message }));
			}
		}

		// API: Add Score/Points Override
		if (req.url === '/api/config/override' && req.method === 'POST') {
			try {
				const { league, gameId, teamId, score } = await parseJsonBody(req);
				if (!league || !gameId || !teamId || score === undefined) {
					res.writeHead(400, { 'Content-Type': 'application/json' });
					return res.end(JSON.stringify({ error: 'Missing league, gameId, teamId, or score in request body.' }));
				}

				const configPath = path.join(projectRoot, 'config', `${league.toLowerCase()}_overrides.json`);
				let overrides = {};

				if (fs.existsSync(configPath)) {
					const content = fs.readFileSync(configPath, 'utf8');
					overrides = JSON.parse(content);
				}

				if (!overrides[gameId]) {
					overrides[gameId] = {};
				}
				overrides[gameId][teamId] = Number(score);

				// Ensure parent directory exists
				fs.mkdirSync(path.dirname(configPath), { recursive: true });
				fs.writeFileSync(configPath, JSON.stringify(overrides, null, 2), 'utf8');

				console.log(`📝 Added game override for "${gameId}" (Team "${teamId}" -> ${score} pts) in config overrides.`);

				res.writeHead(200, { 'Content-Type': 'application/json' });
				return res.end(JSON.stringify({ success: true, message: `Successfully registered override for game "${gameId}".` }));
			} catch (err) {
				res.writeHead(500, { 'Content-Type': 'application/json' });
				return res.end(JSON.stringify({ error: err.message }));
			}
		}

		// API: Trigger Targeted Pipeline Rerun
		if (req.url === '/api/pipeline/rerun' && req.method === 'POST') {
			try {
				const { league, season, gameId } = await parseJsonBody(req);
				if (!league || !season || !gameId) {
					res.writeHead(400, { 'Content-Type': 'application/json' });
					return res.end(JSON.stringify({ error: 'Missing league, season, or gameId in request body.' }));
				}

				// Strict input validation to prevent shell or argument-level injection/malicious input
				const leagueRegex = /^[a-zA-Z0-9_\-]+$/;
				const seasonRegex = /^\d{4}$/;
				const gameIdRegex = /^[a-zA-Z0-9_\-]+$/;

				if (!leagueRegex.test(league) || !seasonRegex.test(String(season)) || !gameIdRegex.test(gameId)) {
					res.writeHead(400, { 'Content-Type': 'application/json' });
					return res.end(JSON.stringify({ error: 'Invalid input parameters. Only alphanumeric, hyphen, and underscore characters are allowed.' }));
				}

				const args = [
					'run.js',
					`--league=${league.toLowerCase()}`,
					`--years=${season}`,
					'--step=extract,transform,load',
					`--games=${gameId}`
				];

				console.log(`🚀 Executing targeted secure rerun: node ${args.join(' ')}`);

				const cleanEnv = { ...process.env };
				for (const key of Object.keys(cleanEnv)) {
					if (key.startsWith('NODE_TEST_') || key === 'NODE_CHANNEL_FD') {
						delete cleanEnv[key];
					}
				}

				const child = spawnProcess(process.execPath, args, { cwd: projectRoot, env: cleanEnv });

				let stdout = '';
				let stderr = '';

				child.stdout.on('data', (data) => {
					stdout += data.toString();
				});

				child.stderr.on('data', (data) => {
					stderr += data.toString();
				});
				child.on('error', (error) => {
					if (res.writableEnded) return;
					res.writeHead(500, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ success: false, error: `Could not start targeted rerun: ${error.message}`, stdout, stderr }));
				});

				child.on('close', (code) => {
					if (res.writableEnded) return;
					if (code !== 0) {
						console.error(`❌ Targeted rerun failed with exit code ${code}`);
						res.writeHead(500, { 'Content-Type': 'application/json' });
						return res.end(JSON.stringify({ success: false, error: `Rerun process exited with code ${code}`, stdout, stderr }));
					}
					console.log(`✅ Targeted rerun completed successfully.`);
					res.writeHead(200, { 'Content-Type': 'application/json' });
					return res.end(JSON.stringify({ success: true, stdout, stderr }));
				});
			} catch (err) {
				res.writeHead(500, { 'Content-Type': 'application/json' });
				return res.end(JSON.stringify({ error: err.message }));
			}
			return;
		}

		// API: Delete Unplayed Games and Rerun Transform & Load
		if (req.url === '/api/unplayed/delete' && req.method === 'POST') {
			try {
				const { league, season, gameId } = await parseJsonBody(req);
				if (!league || !season) {
					res.writeHead(400, { 'Content-Type': 'application/json' });
					return res.end(JSON.stringify({ error: 'Missing league or season in request body.' }));
				}

				// Strict input validation to prevent shell/argument injection
				const leagueRegex = /^[a-zA-Z0-9_\-]+$/;
				const seasonRegex = /^\d{4}$/;
				const gameIdRegex = /^[a-zA-Z0-9_\-]+$/;

				if (!leagueRegex.test(league) || !seasonRegex.test(String(season)) || (gameId && !gameIdRegex.test(gameId))) {
					res.writeHead(400, { 'Content-Type': 'application/json' });
					return res.end(JSON.stringify({ error: 'Invalid input parameters. Only alphanumeric, hyphen, and underscore characters are allowed.' }));
				}

				const rawSeasonDir = path.resolve(projectRoot, 'data/raw', league.toLowerCase(), String(season));
				let deletedCount = 0;
				const deletedGames = [];

				if (fs.existsSync(rawSeasonDir)) {
					const files = fs.readdirSync(rawSeasonDir);
					for (const file of files) {
						if (file.endsWith('.json')) {
							const fileGameId = file.replace('.json', '');
							if (gameId && fileGameId !== gameId) {
								continue;
							}

							const filePath = path.join(rawSeasonDir, file);
							try {
								const content = fs.readFileSync(filePath, 'utf8');
								const raw = JSON.parse(content);
								if (raw && BaseNormalizer.isGameUnplayed(raw, league)) {
									fs.unlinkSync(filePath);
									deletedCount++;
									deletedGames.push(fileGameId);
								}
							} catch (e) {
								console.error(`❌ Error reading or deleting file ${file}:`, e.message);
							}
						}
					}
				}

				console.log(`🗑️ Deleted ${deletedCount} unplayed games for ${league} - ${season}: ${deletedGames.join(', ')}`);

				// Now rerun transform and load stages
				const args = [
					'run.js',
					`--league=${league.toLowerCase()}`,
					`--years=${season}`,
					'--step=transform,load'
				];

				console.log(`🚀 Executing transform & load rerun: node ${args.join(' ')}`);

				const cleanEnv = { ...process.env };
				for (const key of Object.keys(cleanEnv)) {
					if (key.startsWith('NODE_TEST_') || key === 'NODE_CHANNEL_FD') {
						delete cleanEnv[key];
					}
				}

				const child = spawnProcess(process.execPath, args, { cwd: projectRoot, env: cleanEnv });

				let stdout = '';
				let stderr = '';

				child.stdout.on('data', (data) => {
					stdout += data.toString();
				});

				child.stderr.on('data', (data) => {
					stderr += data.toString();
				});
				child.on('error', (error) => {
					if (res.writableEnded) return;
					res.writeHead(500, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ success: false, error: `Could not start transform/load rerun: ${error.message}`, deletedCount, deletedGames, stdout, stderr }));
				});

				child.on('close', (code) => {
					if (res.writableEnded) return;
					if (code !== 0) {
						console.error(`❌ Transform & Load rerun failed with exit code ${code}`);
						res.writeHead(500, { 'Content-Type': 'application/json' });
						return res.end(JSON.stringify({
							success: false,
							error: `Transform/load rerun process exited with code ${code}`,
							deletedCount,
							deletedGames,
							stdout,
							stderr
						}));
					}
					console.log(`✅ Transform & load rerun completed successfully.`);
					res.writeHead(200, { 'Content-Type': 'application/json' });
					return res.end(JSON.stringify({
						success: true,
						deletedCount,
						deletedGames,
						stdout,
						stderr
					}));
				});
			} catch (err) {
				res.writeHead(500, { 'Content-Type': 'application/json' });
				return res.end(JSON.stringify({ error: err.message }));
			}
			return;
		}

		// Serve static dashboard HTML
		const publicDir = path.join(__dirname, 'public');
		let filePath = path.join(publicDir, 'index.html');

		// Simple routing for static files inside public/
		if (req.url !== '/' && req.url !== '/index.html') {
			const safeSuffix = req.url.replace(/^\/+/, '');
			filePath = path.join(publicDir, safeSuffix);
		}

		if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
			const ext = path.extname(filePath);
			let contentType = 'text/html';
			if (ext === '.css') contentType = 'text/css';
			if (ext === '.js') contentType = 'application/javascript';
			if (ext === '.json') contentType = 'application/json';

			try {
				const content = fs.readFileSync(filePath);
				res.writeHead(200, { 'Content-Type': contentType });
				return res.end(content);
			} catch (err) {
				res.writeHead(500, { 'Content-Type': 'text/plain' });
				return res.end(`500 Internal Server Error: ${err.message}`);
			}
		}

		// 404 Fallback
		res.writeHead(404, { 'Content-Type': 'text/plain' });
		res.end('404 Not Found');
	});

	server.listen(port, options.host ?? '0.0.0.0', () => {
		const address = server.address();
		const listeningPort = address && typeof address === 'object' ? address.port : port;
		console.log(`📊 Audit Dashboard live at http://localhost:${listeningPort}`);
	});

	return server;
}

// Support running the server directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	startServer();
}
