#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

/**
 * @description Inventories the fields actually present in the retained native box-score and
 * play-by-play captures for the six leagues that publish no provider-native rating series
 * (EuroLeague, EuroCup, BNXT, Korisliiga, CBA, NBL). It answers one Gate B question per league:
 * which team/player boxes and which PBP structures exist, and is a provider-native possession or
 * rating field among them? Absence here means "not found in the inspected capture", never
 * "the provider cannot supply it".
 */

const root = path.resolve(import.meta.dirname, '..');
const reportArg = process.argv.find((arg) => arg.startsWith('--report='))?.slice('--report='.length);
const maxBoxFiles = Number(process.argv.find((arg) => arg.startsWith('--max-box='))?.slice('--max-box='.length) || 60);
const maxPbpFiles = Number(process.argv.find((arg) => arg.startsWith('--max-pbp='))?.slice('--max-pbp='.length) || 10);

/** Core box fields the descriptive metric registry depends on. */
const requiredBoxFields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf'];

/** Field-name patterns that would signal a provider-native possession or rating series. */
const ratingFieldPatterns = {
	possessions: /poss/i,
	pace: /^pace$|pace_?$|pace$/i,
	offensiveRating: /off(ensive)?_?rtg|offensive_?rating|off_?rating/i,
	defensiveRating: /def(ensive)?_?rtg|defensive_?rating|def_?rating/i,
	netRating: /net_?rtg|net_?rating/i,
};

const leagueSpecs = [
	{
		code: 'euroleague',
		box: [{ directory: 'data/raw/europe/2026', competition: 'euroleague' }],
		pbp: ['data/raw/europe/pbp/euroleague'],
	},
	{
		code: 'eurocup',
		box: [{ directory: 'data/raw/europe/2026', competition: 'eurocup' }],
		pbp: ['data/raw/europe/pbp/eurocup'],
	},
	{
		code: 'bnxt',
		box: [
			{ directory: 'data/raw/europe/bnxt/2026' },
			{ directory: 'data/raw/europe/2026', competition: 'bnxt' },
		],
		pbp: ['data/raw/europe/pbp/bnxt'],
	},
	{
		code: 'korisliiga',
		box: [
			{ directory: 'data/raw/europe/korisliiga/2026' },
			{ directory: 'data/raw/europe/2026', competition: 'korisliiga' },
		],
		pbp: ['data/raw/europe/pbp/korisliiga'],
	},
	{
		code: 'cba',
		box: [{ directory: 'data/raw/cba/2026' }],
		pbp: ['data/raw/cba/pbp/2026'],
	},
	{
		code: 'nbl',
		box: [{ directory: 'data/raw/nbl/2026' }],
		pbp: ['data/raw/nbl/pbp/2026'],
	},
];

/**
 * @description Reads a JSON file, returning null when the file is absent or unparseable.
 * @param {string} filePath - Absolute path to the capture.
 * @returns {unknown} Parsed payload, or null.
 */
function readJson(filePath) {
	try {
		return JSON.parse(fs.readFileSync(filePath, 'utf8'));
	} catch {
		return null;
	}
}

/**
 * @description Lists capture files for one league, de-duplicated by game ID.
 * @param {typeof leagueSpecs[number]} spec - League specification.
 * @returns {Map<string, string>} Game ID to absolute file path.
 */
function boxFiles(spec) {
	const files = new Map();
	for (const entry of spec.box) {
		const directory = path.join(root, entry.directory);
		if (!fs.existsSync(directory)) continue;
		for (const name of fs.readdirSync(directory).sort()) {
			if (!name.endsWith('.json')) continue;
			const filePath = path.join(directory, name);
			const payload = readJson(filePath);
			if (payload === null || typeof payload !== 'object') continue;
			if (entry.competition && /** @type {any} */ (payload).competitionId !== entry.competition) continue;
			const gameId = String(/** @type {any} */ (payload).gameId ?? name.replace(/\.json$/, ''));
			if (!files.has(gameId)) files.set(gameId, filePath);
		}
	}
	return files;
}

/**
 * @description Extracts the event array from a PBP capture whatever its envelope.
 * @param {unknown} payload - Parsed PBP capture.
 * @returns {Array<Record<string, unknown>> | null} Events, or null when no array is present.
 */
function eventsOf(payload) {
	if (Array.isArray(payload)) return payload;
	if (payload === null || typeof payload !== 'object') return null;
	const record = /** @type {Record<string, unknown>} */ (payload);
	for (const key of ['events', 'plays', 'playByPlay', 'actions', 'play_by_play', 'pbp']) {
		if (Array.isArray(record[key])) return /** @type {Array<Record<string, unknown>>} */ (record[key]);
	}
	for (const key of ['data', 'game']) {
		const nested = record[key];
		if (Array.isArray(nested)) return /** @type {Array<Record<string, unknown>>} */ (nested);
		if (nested && typeof nested === 'object') {
			const events = eventsOf(nested);
			if (events) return events;
		}
	}
	// EuroLeague publishes one object per period (`FirstQuarter`, `SecondQuarter`, ...) keyed by
	// sequence number; flatten those period maps into event rows.
	const periodRows = [];
	for (const value of Object.values(record)) {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
		for (const period of Object.values(value)) {
			if (Array.isArray(period)) {
				const rows = period.filter((row) => row !== null && typeof row === 'object');
				if (rows.length > 0) periodRows.push(.../** @type {Array<Record<string, unknown>>} */ (rows));
				continue;
			}
			if (period === null || typeof period !== 'object') continue;
			const rows = Object.values(period).filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row));
			if (rows.length > 0) periodRows.push(.../** @type {Array<Record<string, unknown>>} */ (rows));
		}
	}
	if (periodRows.length > 0) return periodRows;
	return null;
}

/**
 * @description Collects the union of keys across rows and counts how often each appears.
 * @param {Array<Record<string, unknown>>} rows - Rows to scan.
 * @returns {Record<string, number>} Key frequency.
 */
function keyFrequency(rows) {
	const counts = {};
	for (const row of rows) {
		if (row === null || typeof row !== 'object') continue;
		for (const key of Object.keys(row)) counts[key] = (counts[key] ?? 0) + 1;
	}
	return counts;
}

/**
 * @description Counts occurrences of each string value in a column.
 * @param {Array<Record<string, unknown>>} rows - Rows to scan.
 * @param {string} column - Column whose values are counted.
 * @returns {Record<string, number>} Value frequency, descending.
 */
function valueFrequency(rows, column) {
	const counts = {};
	for (const row of rows) {
		if (row === null || typeof row !== 'object') continue;
		const value = String(row[column] ?? 'unknown');
		counts[value] = (counts[value] ?? 0) + 1;
	}
	return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
}

/**
 * @description Reports which rating-like field names appear in a field set.
 * @param {string[]} fields - Field names to scan.
 * @returns {Record<string, string[]>} Matched fields per provider-metric concept.
 */
function ratingFields(fields) {
	const found = /** @type {Record<string, string[]>} */ ({});
	for (const [concept, pattern] of Object.entries(ratingFieldPatterns)) {
		found[concept] = fields.filter((field) => pattern.test(field));
	}
	return found;
}

const reports = [];
for (const spec of leagueSpecs) {
	const files = boxFiles(spec);
	const gameIds = [...files.keys()].slice(0, maxBoxFiles);
	const teamStatistics = [];
	const playerStatistics = [];
	const topLevelKeys = [];
	let gamesWithTeamStatistics = 0;
	let gamesWithPlayerBoxes = 0;
	for (const gameId of gameIds) {
		const payload = readJson(/** @type {string} */ (files.get(gameId)));
		if (payload === null || typeof payload !== 'object') continue;
		topLevelKeys.push(Object.keys(payload).join(','));
		const sides = [/** @type {any} */ (payload).homeTeam, /** @type {any} */ (payload).awayTeam].filter(Boolean);
		const statistics = sides.map((side) => side.statistics).filter(Boolean);
		if (statistics.length === 2) gamesWithTeamStatistics += 1;
		teamStatistics.push(...statistics);
		const players = sides.flatMap((side) => Array.isArray(side.players) ? side.players : []);
		if (players.length > 0) gamesWithPlayerBoxes += 1;
		playerStatistics.push(...players.map((player) => player?.statistics).filter(Boolean));
	}
	const teamStatisticsCarried = teamStatistics.length > 0;
	const teamFields = Object.keys(keyFrequency(teamStatistics)).sort();
	const playerFields = Object.keys(keyFrequency(playerStatistics)).sort();
	// Three of these leagues publish no team row at all: their team totals are the sum of the
	// player boxes, so the player field set is the only team-level evidence in the capture.
	const teamEvidenceFields = teamStatisticsCarried ? teamFields : playerFields;
	const missingTeamFields = requiredBoxFields.filter((field) => !teamEvidenceFields.includes(field));
	const missingPlayerFields = requiredBoxFields.filter((field) => !playerFields.includes(field));

	const pbp = { inspectedFiles: 0, eventFields: [], eventTypeCounts: {}, gamesWithEvents: 0, pointAndClockFields: [] };
	const eventRows = [];
	for (const directory of spec.pbp) {
		const absolute = path.join(root, directory);
		if (!fs.existsSync(absolute)) continue;
		// Each league keeps its play-by-play under a season directory; the newest is the sample.
		const entries = fs.readdirSync(absolute);
		const seasonDirectories = entries.filter((name) => fs.statSync(path.join(absolute, name)).isDirectory()).sort();
		const captureDirectory = seasonDirectories.length > 0
			? path.join(absolute, seasonDirectories.at(-1) ?? '')
			: absolute;
		const names = fs.readdirSync(captureDirectory).filter((name) => name.endsWith('.json')).sort().slice(0, maxPbpFiles);
		for (const name of names) {
			pbp.inspectedFiles += 1;
			const events = eventsOf(readJson(path.join(captureDirectory, name)));
			if (!events || events.length === 0) continue;
			pbp.gamesWithEvents += 1;
			eventRows.push(...events);
		}
	}
	pbp.eventFields = Object.keys(keyFrequency(eventRows)).sort();
	const typeColumn = ['type', 'eventType', 'actionType', 'event_type', 'action_type', 'PLAYTYPE', 'TYPE']
		.find((column) => eventRows.some((event) => column in event));
	pbp.eventTypeColumn = typeColumn ?? null;
	pbp.eventTypeCounts = typeColumn ? valueFrequency(eventRows, typeColumn) : {};
	pbp.pointAndClockFields = pbp.eventFields.filter((field) => /score|pt|point|clock|min|sec|period|quarter/i.test(field));

	reports.push({
		league: spec.code,
		boxCaptures: {
			retainedGames: files.size,
			inspectedGames: gameIds.length,
			gamesWithTwoTeamStatistics: gamesWithTeamStatistics,
			gamesWithPlayerBoxes: gamesWithPlayerBoxes,
			envelopeKeys: [...new Set(topLevelKeys)],
			teamStatisticsCarried,
			teamStatisticFields: teamFields,
			playerStatisticFields: playerFields,
			requiredTeamFieldsMissing: missingTeamFields,
			requiredPlayerFieldsMissing: missingPlayerFields,
			providerNativeFields: {
				team: ratingFields(teamEvidenceFields),
				player: ratingFields(playerFields),
			},
			providerNativePresent: Object.values(ratingFields(teamEvidenceFields)).some((fields) => fields.length > 0),
		},
		playByPlay: pbp,
		interpretation: `${teamStatisticsCarried ? 'Team box' : 'No team row; player boxes (team totals are player sums)'} carries ${teamEvidenceFields.length} fields and ${missingTeamFields.length === 0 ? 'all' : `${requiredBoxFields.length - missingTeamFields.length}/${requiredBoxFields.length}`} required box fields; ${
			Object.values(ratingFields(teamEvidenceFields)).some((fields) => fields.length > 0)
				? 'a provider-native possession/rating field is present and must be kept as its own series.'
				: 'no provider-native possession or rating field appears in the inspected captures, so team ratings remain a labelled box estimate.'
		}`,
	});
}

const output = {
	auditVersion: 'native-field-inventory-v1',
	generatedAt: new Date().toISOString(),
	maxBoxFiles,
	maxPbpFiles,
	minimumBoxFieldSet: requiredBoxFields,
	reports,
};
const serialized = `${JSON.stringify(output, null, 2)}\n`;
if (reportArg) {
	const reportPath = path.resolve(reportArg);
	fs.mkdirSync(path.dirname(reportPath), { recursive: true });
	fs.writeFileSync(reportPath, serialized);
	console.log(`wrote ${reportPath}`);
} else {
	console.log(serialized);
}
for (const report of reports) {
	console.log(
		`${report.league.padEnd(12)} box ${String(report.boxCaptures.inspectedGames).padStart(3)}/${String(report.boxCaptures.retainedGames).padStart(3)}`
		+ ` teamFields=${report.boxCaptures.teamStatisticFields.length}`
		+ ` missing=${report.boxCaptures.requiredTeamFieldsMissing.length === 0 ? '-' : report.boxCaptures.requiredTeamFieldsMissing.join('|')}`
		+ ` nativeRatings=${report.boxCaptures.providerNativePresent ? 'present' : 'absent'}`
		+ ` pbpFiles=${report.playByPlay.inspectedFiles} events=${report.playByPlay.gamesWithEvents}`
		+ ` pbpFields=${report.playByPlay.eventFields.length}`,
	);
}
