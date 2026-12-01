import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_INPUT = path.join(ROOT, 'data/raw/bleague/pbp/2026');

export function getDefaultInputDirectory() {
	return DEFAULT_INPUT;
}

function finite(value) {
	return typeof value === 'number' && Number.isFinite(value);
}

function parseMinutes(value) {
	if (typeof value !== 'string' || !value || value === 'DNP') return null;
	const parts = value.split(':').map(Number);
	if (parts.length !== 2 || parts.some(part => !Number.isFinite(part))) return null;
	return parts[0] + parts[1] / 60;
}

function ratio(numerator, denominator) {
	return finite(numerator) && finite(denominator) && denominator > 0
		? numerator / denominator : null;
}

function summarize(values) {
	const sorted = [...values].sort((a, b) => a.absoluteError - b.absoluteError);
	const quantile = (fraction) => sorted.length ? sorted[Math.floor((sorted.length - 1) * fraction)]?.absoluteError ?? null : null;
	return {
		compared: sorted.length,
		meanAbsoluteError: sorted.length ? sorted.reduce((sum, value) => sum + value.absoluteError, 0) / sorted.length : null,
		p50AbsoluteError: quantile(0.5),
		p90AbsoluteError: quantile(0.9),
		p95AbsoluteError: quantile(0.95),
		p99AbsoluteError: quantile(0.99),
		maxAbsoluteError: sorted.at(-1)?.absoluteError ?? null,
		within0_0001: sorted.filter(value => value.absoluteError <= 0.0001).length,
		within0_01: sorted.filter(value => value.absoluteError <= 0.01).length,
		largeResiduals: sorted.filter(value => value.absoluteError > 1).slice(-10).reverse(),
	};
}

export function auditBLeaguePlayerRates(inputDirectory = DEFAULT_INPUT) {
	const comparisons = { efg: [], ts: [], usage: [], assistsPerTurnover: [] };
	const games = new Set();
	let teamRows = 0;
	let playerRows = 0;
	let zeroTurnoverProviderZeros = 0;
	for (const file of fs.readdirSync(inputDirectory).filter(name => name.endsWith('.json')).sort()) {
		const gameId = path.basename(file, '.json');
		const game = JSON.parse(fs.readFileSync(path.join(inputDirectory, file), 'utf8'));
		if (!Array.isArray(game.HomeBoxscores) || !Array.isArray(game.AwayBoxscores)) continue;
		const sides = [game.HomeBoxscores, game.AwayBoxscores];
		const fullGameRows = sides.map(rows => ({
			rows,
			team: rows.find(row => row.Category === 3 && row.PeriodCategory === 18) ?? null,
		}));
		if (fullGameRows.some(({ team }) => team === null)) continue;
		games.add(gameId);
		for (const { rows, team } of fullGameRows) {
			if (!team) continue;
			teamRows += 1;
			const teamMinutes = parseMinutes(team.PlayTime);
			const teamFga = finite(team.PT2A) && finite(team.PT3A) ? team.PT2A + team.PT3A : null;
			const teamUsageDenominator = teamFga !== null && finite(team.FTA) && finite(team.TO)
				? teamFga + 0.44 * team.FTA + team.TO : null;
			for (const player of rows.filter(row => row.Category === 1 && row.PeriodCategory === 18)) {
				playerRows += 1;
				const playerMinutes = parseMinutes(player.PlayTime);
				const fga = finite(player.PT2A) && finite(player.PT3A) ? player.PT2A + player.PT3A : null;
				const fgm = finite(player.PT2M) && finite(player.PT3M) ? player.PT2M + player.PT3M : null;
				const record = (metric, provider, calculated, numerator, denominator) => {
					if (!finite(provider) || calculated === null) return;
					comparisons[metric].push({
						gameId, playerId: String(player.PlayerID ?? ''), playTime: player.PlayTime,
						provider, calculated, numerator, denominator,
						absoluteError: Math.abs(provider - calculated),
					});
				};
				const efgDenominator = fga;
				const efgNumerator = fgm !== null && finite(player.PT3M) ? fgm + 0.5 * player.PT3M : null;
				record('efg', player.EFG, ratio(efgNumerator, efgDenominator), efgNumerator, efgDenominator);
				const tsDenominator = fga !== null && finite(player.FTA) ? 2 * (fga + 0.44 * player.FTA) : null;
				record('ts', player.TS, ratio(player.Point, tsDenominator), player.Point, tsDenominator);
				if (player.TO > 0) record('assistsPerTurnover', player.AST_TO,
					ratio(player.AS, player.TO), player.AS, player.TO);
				else if (player.TO === 0 && player.AST_TO === 0) zeroTurnoverProviderZeros += 1;
				if (playerMinutes !== null && playerMinutes > 0 && teamMinutes !== null && teamMinutes > 0
					&& teamUsageDenominator !== null && teamUsageDenominator > 0 && finite(player.USG)
					&& fga !== null && finite(player.FTA) && finite(player.TO)) {
					const playerUsageNumerator = fga + 0.44 * player.FTA + player.TO;
					const usage = 100 * playerUsageNumerator * (teamMinutes / 5)
						/ (playerMinutes * teamUsageDenominator);
					record('usage', player.USG, usage, playerUsageNumerator * (teamMinutes / 5),
						playerMinutes * teamUsageDenominator);
				}
			}
		}
	}
	return {
		status: 'reported',
		league: 'BLEAGUE',
		season: path.basename(inputDirectory),
		source: 'official B.League full-game box-score summary rows in captured raw game responses',
		games: games.size,
		teamRows,
		playerRows,
		formulaUnits: 'percentage-style rates are fractions; USG is percentage points; AST/TO is a count ratio',
		metrics: Object.fromEntries(Object.entries(comparisons).map(([name, values]) => [name, summarize(values)])),
		undefinedASTTOProviderZeroRows: zeroTurnoverProviderZeros,
		limitations: [
			'Provider values are compared only when a required positive denominator and a finite provider value are present.',
			'B.League PlayTime is displayed to whole seconds; low-minute USG residuals may reflect hidden subsecond minutes or provider conventions.',
			'AST/TO with zero turnovers is undefined by the analysis contract even where the provider emits zero.',
			'This validates descriptive box rates only, not lineup-adjusted impact, possession ownership, or predictive lift.',
		],
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const inputDirectory = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_INPUT;
	console.log(JSON.stringify(auditBLeaguePlayerRates(inputDirectory), null, 2));
}
