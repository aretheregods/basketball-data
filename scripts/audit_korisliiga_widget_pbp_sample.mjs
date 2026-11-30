import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractKorisliigaWidgetStarterContext } from '../src/scrapers/europe/pbp/KorisliigaPbpTransformer.mjs';
import { reconstructKorisliigaWidgetPossessionCandidate } from '../src/analysis/possessions/korisliiga-widget-candidate.mjs';

const projectRoot = path.resolve(import.meta.dirname, '..');
const workspaceRoot = path.resolve(projectRoot, '..');
const schedulePath = path.join(projectRoot, 'data/raw/europe/schedule_korisliiga_2026.json');
const captureRoot = path.join(projectRoot, 'data/raw/provider-native-captures/korisliiga-widget-sample-2026-11-30');
const databasePath = path.join(projectRoot, 'data/SQL/FINNISH_KORSILIIGA.sqlite');
const reportPath = path.join(workspaceRoot, 'docs/analysis-audits/korisliiga-2026-widget-pbp-multigame-audit.json');
const games = [
	{ label: 'reg-20260929', publicId: '4f88daf3-b60a-5822-aa6f-965309c48522' },
	{ label: 'ot-20261006', publicId: 'b0bc8c95-756c-5b2d-9e87-cf86535e7bba' },
	{ label: 'ot-20261010', publicId: '3c9f1bce-8ffe-5b2e-929d-50d7a9407bd9' },
	{ label: 'ot-20261021', publicId: '53263c2a-9599-52bb-a989-c002eaf30103' },
	{ label: 'reg-20261024', publicId: '32a2b67b-4ef0-5ddc-b563-f3888202f913' },
	{ label: 'ot-20261104', publicId: 'a395f45a-cee5-5e3e-8be0-cfce2da4b8bb' },
	{ label: 'close-20261107', publicId: 'a4d62bf0-8b78-5e8d-a090-dd62e649bf12' },
	{ label: 'latest-20261121', publicId: '3fe25428-4380-57ea-996a-c1a082fa4bb0' },
];

const readJson = async (filePath) => JSON.parse(await readFile(filePath, 'utf8'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const normalizeName = (value) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase().replace(/[^a-z0-9]/g, '');
const canonicalJson = (value) => {
	if (Array.isArray(value)) return value.map(canonicalJson);
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]));
};
const stableSerialize = (value) => JSON.stringify(canonicalJson(value));
const parseClock = (value) => {
	const match = String(value || '').match(/^PT(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
	return match ? (Number(match[1] || 0) * 60) + Number(match[2] || 0) : null;
};
const parseMinutes = (value) => {
	const provider = String(value || '').match(/^PT(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
	if (provider) return (Number(provider[1] || 0) * 60) + Number(provider[2] || 0);
	const clock = String(value || '').match(/^(\d+):(\d+(?:\.\d+)?)$/);
	if (clock) return (Number(clock[1]) * 60) + Number(clock[2]);
	const numeric = Number(value);
	return Number.isFinite(numeric) ? numeric * 60 : null;
};
const formatClock = (seconds) => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

const schedulePayload = await readJson(schedulePath);
const schedule = Array.isArray(schedulePayload) ? schedulePayload : schedulePayload.games || schedulePayload.data || [];
const boxDatabaseHash = sha256(await readFile(databasePath));
const db = new DatabaseSync(databasePath, { readOnly: true });
const boxRowsForGame = db.prepare(`SELECT player_name, pts, start_position FROM player_game_stats WHERE game_id = ?`);
const captureManifest = {
	captureId: 'korisliiga-widget-sample-2026-11-30',
	capturedAt: new Date().toISOString(),
	league: 'korisliiga',
	provider: 'Sportradar public embed widget, website ID 322',
	endpoint: 'https://embed-api.eui.connect.sportradar.com/v1/embed/322/fixture_detail',
	files: {},
};
const providerPersonGames = new Map();
const providerPersonNames = new Map();
const scratchStints = [];
const possessionRelevantEventCounts = new Map();
const report = {
	auditId: 'korisliiga-2026-widget-pbp-multigame-audit-v1',
	capturedAt: new Date().toISOString(),
	league: 'korisliiga',
	season: '2026',
	localBoxScoreDatabase: 'basketball-data/data/SQL/FINNISH_KORSILIIGA.sqlite',
	localBoxScoreDatabaseSha256: boxDatabaseHash,
	sampleSize: games.length,
	selection: 'Five overtime fixtures, two regulation fixtures (including the first captured KTP–Bisons game), one close finish, and the latest available completed game in this audit window.',
	games: [],
	limitations: [
		'This is a seven-game source sample, not season-wide availability or provider-correction coverage.',
		'The widget statistics tab exposes five starters per side and its person IDs match every PBP actor ID in this sample; durable provider-ID lineage beyond the sampled games still needs verification.',
		'Four same-clock substitution groups across two games fail starter-seeded lineup-state checks; no complete lineup stints are accepted from this sample.',
		'Possessions are not provider-labelled. Event counts and score reconstruction do not establish possession boundaries or xRAPM readiness.',
		'One direct live ETL recheck of the September 29 fixture now returns the expected Sportradar PBP and statistics tabs (509 events); this verifies retrieval for one fixture, not season-wide completeness or provider correction semantics.',
	],
	conclusion: '',
	canonicalDatabaseModified: false,
	remoteD1Modified: false,
};

for (const selected of games) {
	const scheduled = schedule.find((row) => row.game_public_id === selected.publicId);
	if (!scheduled) throw new Error(`Missing local schedule row for ${selected.publicId}`);
	const expectedFixtureId = String(scheduled.game_canonical_id).replace(/^sr:game:/, '');
	const scheduleHomeScore = Number(scheduled.score_a);
	const scheduleAwayScore = Number(scheduled.score_b);
	const [defaultBytes, pbpBytes, statisticsBytes] = await Promise.all([
		readFile(path.join(captureRoot, `${selected.label}-default.json`)),
		readFile(path.join(captureRoot, `${selected.label}-pbp.json`)),
		readFile(path.join(captureRoot, `${selected.label}-statistics.json`)),
	]);
	const defaultPayload = JSON.parse(defaultBytes.toString('utf8'));
	const pbpPayload = JSON.parse(pbpBytes.toString('utf8'));
	const statisticsPayload = JSON.parse(statisticsBytes.toString('utf8'));
	const defaultData = defaultPayload.data || {};
	const data = pbpPayload.data || {};
	const statisticsData = statisticsPayload.data || {};
	let correctionRecheck = null;
	if (['ot-20261021', 'reg-20261024', 'latest-20261121'].includes(selected.label)) {
		const recheckRoot = path.join(captureRoot, 'recheck');
		const [recheckPbpBytes, recheckStatisticsBytes] = await Promise.all([
			readFile(path.join(recheckRoot, `${selected.label}-pbp.json`)),
			readFile(path.join(recheckRoot, `${selected.label}-statistics.json`)),
		]);
		const recheckPbp = JSON.parse(recheckPbpBytes.toString('utf8'));
		const recheckStatistics = JSON.parse(recheckStatisticsBytes.toString('utf8'));
		const originalEvents = (data.periodData || []).flatMap((period) => period.events || []);
		const recheckedEvents = (recheckPbp.data?.periodData || []).flatMap((period) => period.events || []);
		const originalById = new Map(originalEvents.filter((event) => event.eventId).map((event) => [String(event.eventId), event]));
		const recheckById = new Map(recheckedEvents.filter((event) => event.eventId).map((event) => [String(event.eventId), event]));
		const addedEventIds = [...recheckById.keys()].filter((eventId) => !originalById.has(eventId));
		const missingEventIds = [...originalById.keys()].filter((eventId) => !recheckById.has(eventId));
		const changedEventIds = [...originalById.keys()].filter((eventId) => recheckById.has(eventId) && stableSerialize(originalById.get(eventId)) !== stableSerialize(recheckById.get(eventId)));
		const originalStatsBase = statisticsData.statistics?.data?.base;
		const recheckStatsBase = recheckStatistics.data?.statistics?.data?.base;
		correctionRecheck = {
			capturedAt: new Date().toISOString(),
			fixtureIdentityMatches: String((recheckPbp.data?.banner?.fixture || {}).id || '') === expectedFixtureId && String((recheckStatistics.data?.banner?.fixture || {}).id || '') === expectedFixtureId,
			originalEventCount: originalEvents.length,
			recheckEventCount: recheckedEvents.length,
			addedEventIds,
			missingEventIds,
			changedEventIds,
			periodScoresUnchanged: stableSerialize((data.periodData || []).map((period) => period.teamScore)) === stableSerialize((recheckPbp.data?.periodData || []).map((period) => period.teamScore)),
			statisticsTabSemanticallyUnchanged: stableSerialize(originalStatsBase) === stableSerialize(recheckStatsBase),
			pbpContentUnchanged: addedEventIds.length === 0 && missingEventIds.length === 0 && changedEventIds.length === 0 && stableSerialize(data.periodData) === stableSerialize(recheckPbp.data?.periodData),
			originalPbpSha256: sha256(pbpBytes),
		recheckPbpSha256: sha256(recheckPbpBytes),
			originalStatisticsSha256: sha256(statisticsBytes),
			recheckStatisticsSha256: sha256(recheckStatisticsBytes),
		};
		captureManifest.files[`recheck/${selected.label}-pbp.json`] = { bytes: recheckPbpBytes.length, sha256: sha256(recheckPbpBytes), providerFixtureId: expectedFixtureId, recheck: true };
		captureManifest.files[`recheck/${selected.label}-statistics.json`] = { bytes: recheckStatisticsBytes.length, sha256: sha256(recheckStatisticsBytes), providerFixtureId: expectedFixtureId, recheck: true };
	}
	const fixture = data.banner?.fixture || data.fixture;
	const fixtureId = String(fixture?.id || fixture?.fixtureId || '');
	if (fixtureId !== expectedFixtureId) throw new Error(`${selected.label}: fixture ID ${fixtureId} != schedule ${expectedFixtureId}`);
	if (defaultData.banner?.fixture?.id !== expectedFixtureId) throw new Error(`${selected.label}: default fixture response ID mismatch`);
	if (data.sub !== 'pbp') throw new Error(`${selected.label}: response is not the PBP tab`);
	if (statisticsData.sub !== 'statistics' || statisticsData.banner?.fixture?.id !== expectedFixtureId) throw new Error(`${selected.label}: official statistics tab fixture identity mismatch`);
	const competitors = fixture.competitors || [];
	const home = competitors.find((team) => team.isHome) || competitors[0];
	const away = competitors.find((team) => !team.isHome) || competitors[1];
	if (normalizeName(home?.name) !== normalizeName(scheduled.team_a_name_en) || normalizeName(away?.name) !== normalizeName(scheduled.team_b_name_en)) {
		throw new Error(`${selected.label}: provider team identities do not match scheduled home/away teams`);
	}
	const periodData = data.periodData || [];
	const events = periodData.flatMap((period) => period.events || []);
	for (const event of events) {
		const type = String(event.eventType || '').toLowerCase();
		if (!['freethrow', 'foul', 'rebound', 'turnover', '2pt', '3pt'].includes(type)) continue;
		const key = `${type}:${String(event.eventSubType || '(none)')}`;
		possessionRelevantEventCounts.set(key, (possessionRelevantEventCounts.get(key) || 0) + 1);
	}
	const statisticsSides = statisticsData.statistics?.data?.base || {};
	const providerRowsFor = (side) => (statisticsSides[side]?.persons || []).flatMap((group) => group.rows || []);
	const providerHomeRows = providerRowsFor('home');
	const providerAwayRows = providerRowsFor('away');
	const providerRoster = [...providerHomeRows, ...providerAwayRows];
	const starterContext = extractKorisliigaWidgetStarterContext({ providerFixtureId: expectedFixtureId, providerStatistics: statisticsPayload });
	if (!starterContext || starterContext.homeTeamId !== home.entityId || starterContext.awayTeamId !== away.entityId) {
		throw new Error(`${selected.label}: official widget starters could not be normalized into canonical game sides`);
	}
	const eventCountsFor = (entityId) => {
		const teamEvents = events.filter((event) => String(event.entityId) === String(entityId));
		const shots2 = teamEvents.filter((event) => String(event.eventType).toLowerCase() === '2pt');
		const shots3 = teamEvents.filter((event) => String(event.eventType).toLowerCase() === '3pt');
		const freeThrows = teamEvents.filter((event) => String(event.eventType).toLowerCase() === 'freethrow');
		const rebounds = teamEvents.filter((event) => String(event.eventType).toLowerCase() === 'rebound');
		const countType = (type) => teamEvents.filter((event) => String(event.eventType).toLowerCase() === type).length;
		return {
			fieldGoalsAttempted: shots2.length + shots3.length,
			fieldGoalsMade: shots2.filter((event) => event.success === true).length + shots3.filter((event) => event.success === true).length,
			threePointsAttempted: shots3.length,
			threePointsMade: shots3.filter((event) => event.success === true).length,
			freeThrowsAttempted: freeThrows.length,
			freeThrowsMade: freeThrows.filter((event) => event.success === true).length,
			reboundsOffensive: rebounds.filter((event) => String(event.eventSubType).toLowerCase() === 'offensive').length,
			reboundsDefensive: rebounds.filter((event) => String(event.eventSubType).toLowerCase() === 'defensive').length,
			turnovers: countType('turnover'),
			assists: countType('assist'),
			steals: countType('steal'),
			blocks: countType('block'),
		};
	};
	const statsForSide = (side) => statisticsSides[side]?.entity || {};
	const metricPairs = (side, entityId) => {
		const pbp = eventCountsFor(entityId);
		const box = statsForSide(side);
		const pairs = {
			fieldGoalsAttempted: { pbp: pbp.fieldGoalsAttempted, box: Number(box.pointsTwoAttempted || 0) + Number(box.pointsThreeAttempted || 0) },
			fieldGoalsMade: { pbp: pbp.fieldGoalsMade, box: Number(box.pointsTwoMade || 0) + Number(box.pointsThreeMade || 0) },
			threePointsAttempted: { pbp: pbp.threePointsAttempted, box: Number(box.pointsThreeAttempted || 0) },
			threePointsMade: { pbp: pbp.threePointsMade, box: Number(box.pointsThreeMade || 0) },
			freeThrowsAttempted: { pbp: pbp.freeThrowsAttempted, box: Number(box.freeThrowsAttempted || 0) },
			freeThrowsMade: { pbp: pbp.freeThrowsMade, box: Number(box.freeThrowsMade || 0) },
			reboundsOffensive: { pbp: pbp.reboundsOffensive, box: Number(box.reboundsOffensive || 0) },
			reboundsDefensive: { pbp: pbp.reboundsDefensive, box: Number(box.reboundsDefensive || 0) },
			turnovers: { pbp: pbp.turnovers, box: Number(box.turnovers || 0) },
			assists: { pbp: pbp.assists, box: Number(box.assists || 0) },
			steals: { pbp: pbp.steals, box: Number(box.steals || 0) },
			blocks: { pbp: pbp.blocks, box: Number(box.blocks || 0) },
		};
		return Object.fromEntries(Object.entries(pairs).map(([metric, pair]) => [metric, { ...pair, matches: pair.pbp === pair.box }]));
	};
	const teamEventBoxAudit = { home: metricPairs('home', home.entityId), away: metricPairs('away', away.entityId) };
	const eventBoxMetricPairs = Object.values(teamEventBoxAudit).flatMap((team) => Object.values(team));
	const eventBoxMetricsMatched = eventBoxMetricPairs.filter((pair) => pair.matches).length;
	const eventFlowPossessions = reconstructKorisliigaWidgetPossessionCandidate({ periodData, homeTeamId: home.entityId, awayTeamId: away.entityId });
	const boxPossessionsProxyFor = (side) => {
		const box = statsForSide(side);
		return Number(box.pointsTwoAttempted || 0) + Number(box.pointsThreeAttempted || 0)
			- Number(box.reboundsOffensive || 0) + Number(box.turnovers || 0)
			+ (0.44 * Number(box.freeThrowsAttempted || 0));
	};
	const boxPossessionsProxy = { home: boxPossessionsProxyFor('home'), away: boxPossessionsProxyFor('away') };
	const providerEventFields = [...new Set(events.flatMap((event) => Object.keys(event)))].sort();
	for (const person of providerRoster) {
		if (!person.personId) continue;
		const personId = String(person.personId);
		if (!providerPersonGames.has(personId)) providerPersonGames.set(personId, new Set());
		providerPersonGames.get(personId).add(selected.label);
		if (!providerPersonNames.has(personId)) providerPersonNames.set(personId, new Set());
		providerPersonNames.get(personId).add(String(person.personName || ''));
	}
	const homeStarters = starterContext.home;
	const awayStarters = starterContext.away;
	if (homeStarters.length !== 5 || awayStarters.length !== 5) throw new Error(`${selected.label}: official starter seed is not exactly five players per side (${homeStarters.length}/${awayStarters.length})`);
	const rosterByEntity = new Map([
		[home.entityId, new Set(providerHomeRows.map((row) => String(row.personId)))],
		[away.entityId, new Set(providerAwayRows.map((row) => String(row.personId)))],
	]);
	const lineupByEntity = new Map([
		[home.entityId, new Set(homeStarters.map((row) => row.id))],
		[away.entityId, new Set(awayStarters.map((row) => row.id))],
	]);
	const pbpPersonIds = new Set(events.map((event) => event.personId).filter(Boolean).map(String));
	const statisticsPersonIds = new Set(providerRoster.map((row) => String(row.personId)).filter(Boolean));
	const substitutionGroupKeys = new Set();
	for (const period of periodData) {
		for (const event of period.events || []) {
			if (event.eventType !== 'substitution' || !['in', 'out'].includes(event.eventSubType)) continue;
			const entityId = String(event.entityId || '');
			if (!lineupByEntity.has(entityId) || !event.clock) continue;
			substitutionGroupKeys.add(`${period.periodId}|${event.clock}|${entityId}`);
		}
	}
	const substitutionGroups = [...substitutionGroupKeys].map((key) => {
		const [periodId, clock, entityId] = key.split('|');
		const period = periodData.find((candidate) => String(candidate.periodId) === periodId);
		const group = (period?.events || []).filter((event) => String(event.clock) === clock && String(event.entityId) === entityId && event.eventType === 'substitution');
		const active = lineupByEntity.get(entityId);
		const roster = rosterByEntity.get(entityId);
		const outgoing = group.filter((event) => event.eventSubType === 'out').map((event) => String(event.personId));
		const incoming = group.filter((event) => event.eventSubType === 'in').map((event) => String(event.personId));
		const validOuts = outgoing.length === new Set(outgoing).size && outgoing.every((personId) => active.has(personId));
		const afterOuts = new Set(active);
		for (const personId of outgoing) afterOuts.delete(personId);
		const validIns = incoming.length === new Set(incoming).size && incoming.every((personId) => roster.has(personId) && !afterOuts.has(personId));
		for (const personId of outgoing) active.delete(personId);
		for (const personId of incoming) active.add(personId);
		return { periodId: Number(periodId), clock, entityId, in: incoming.length, out: outgoing.length, incoming, outgoing, names: group.map((event) => ({ name: event.name, direction: event.eventSubType, personId: event.personId })), validOuts, validIns, activeCountAfter: active.size };
	});
	const invalidSubstitutionGroups = substitutionGroups.filter((group) => !group.validOuts || !group.validIns || group.activeCountAfter !== 5);
	const hasChronologyAnomaly = periodData.some((period) => {
		let previousClock = Infinity;
		for (const event of period.events || []) {
			const seconds = parseClock(event.clock);
			if (seconds === null) continue;
			if (seconds > previousClock) return true;
			previousClock = seconds;
		}
		return false;
	});
	let lineupExposureAudit = null;
	let stintCandidateAudit = null;
	if (invalidSubstitutionGroups.length === 0 && !hasChronologyAnomaly) {
		const exposureByPerson = new Map();
		const candidateLineups = new Map([
				[home.entityId, new Set(homeStarters.map((row) => row.id))],
				[away.entityId, new Set(awayStarters.map((row) => row.id))],
		]);
		let expectedSecondsPerSide = 0;
		for (const period of periodData) {
			const periodLength = period.isOvertime || Number(period.periodId) > 4 ? 300 : 600;
			expectedSecondsPerSide += periodLength * 5;
			let cursor = periodLength;
			const groups = [];
			const seen = new Set();
			for (const event of period.events || []) {
				if (event.eventType !== 'substitution' || !['in', 'out'].includes(event.eventSubType)) continue;
				const entityId = String(event.entityId || '');
				const seconds = parseClock(event.clock);
				if (!candidateLineups.has(entityId) || seconds === null) continue;
				const key = `${seconds}|${entityId}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const groupEvents = (period.events || []).filter((item) => String(item.entityId) === entityId && item.eventType === 'substitution' && parseClock(item.clock) === seconds);
				groups.push({ seconds, entityId, events: groupEvents });
			}
			groups.sort((a, b) => b.seconds - a.seconds);
			for (const group of groups) {
				const duration = cursor - group.seconds;
				if (duration < 0) throw new Error(`${selected.label}: candidate stint clock increased unexpectedly`);
				for (const [entityId, lineup] of candidateLineups) {
					for (const personId of lineup) exposureByPerson.set(personId, (exposureByPerson.get(personId) || 0) + duration);
				}
				const lineup = candidateLineups.get(group.entityId);
				for (const event of group.events.filter((item) => item.eventSubType === 'out')) lineup.delete(String(event.personId));
				for (const event of group.events.filter((item) => item.eventSubType === 'in')) lineup.add(String(event.personId));
				cursor = group.seconds;
			}
			for (const lineup of candidateLineups.values()) {
				for (const personId of lineup) exposureByPerson.set(personId, (exposureByPerson.get(personId) || 0) + cursor);
			}
		}
		const exposureComparisons = providerRoster.filter((person) => person.personId && person.participated).map((person) => {
			const providerSeconds = parseMinutes(person.statistics?.minutes);
			const candidateSeconds = exposureByPerson.get(String(person.personId)) || 0;
			return { personId: person.personId, name: person.personName, providerSeconds, candidateSeconds, differenceSeconds: providerSeconds === null ? null : candidateSeconds - providerSeconds };
		}).filter((person) => person.differenceSeconds !== null);
		const absDiffs = exposureComparisons.map((person) => Math.abs(person.differenceSeconds));
		lineupExposureAudit = {
			eligibleForCandidate: true,
			teamExposureExpectedPlayerSecondsPerSide: expectedSecondsPerSide,
			teamExposurePlayerSeconds: {
				home: providerHomeRows.reduce((sum, person) => sum + (exposureByPerson.get(String(person.personId)) || 0), 0),
				away: providerAwayRows.reduce((sum, person) => sum + (exposureByPerson.get(String(person.personId)) || 0), 0),
			},
			playerComparisons: exposureComparisons.length,
			meanAbsoluteDifferenceSeconds: absDiffs.length ? Number((absDiffs.reduce((sum, value) => sum + value, 0) / absDiffs.length).toFixed(2)) : null,
			maxAbsoluteDifferenceSeconds: absDiffs.length ? Math.max(...absDiffs) : null,
			withinOneMinute: exposureComparisons.filter((person) => Math.abs(person.differenceSeconds) <= 60).length,
			withinThirtySeconds: exposureComparisons.filter((person) => Math.abs(person.differenceSeconds) <= 30).length,
			comparisons: exposureComparisons,
		};
		const stintLineups = new Map([
			[home.entityId, new Set(homeStarters.map((row) => row.id))],
			[away.entityId, new Set(awayStarters.map((row) => row.id))],
		]);
		const cumulativeScore = new Map([[home.entityId, 0], [away.entityId, 0]]);
		const candidateStart = scratchStints.length;
		let sameClockScoringBoundaries = 0;
		for (const period of periodData) {
			const periodLength = period.isOvertime || Number(period.periodId) > 4 ? 300 : 600;
			let cursor = periodLength;
			const clocks = [...new Set((period.events || [])
				.filter((event) => event.eventType === 'substitution' && ['in', 'out'].includes(event.eventSubType))
				.map((event) => parseClock(event.clock)).filter((seconds) => seconds !== null))].sort((a, b) => b - a);
			const appendStint = (endSeconds, scoreSnapshot, endClock) => {
				const duration = cursor - endSeconds;
				const homeScore = Number(scoreSnapshot?.[home.entityId] ?? cumulativeScore.get(home.entityId));
				const awayScore = Number(scoreSnapshot?.[away.entityId] ?? cumulativeScore.get(away.entityId));
				const homeLineup = [...stintLineups.get(home.entityId)].sort();
				const awayLineup = [...stintLineups.get(away.entityId)].sort();
				if (duration > 0) {
					scratchStints.push({
						gameId: `F2026_${scheduled.game_public_id}`,
						providerFixtureId: fixtureId,
						period: Number(period.periodId),
						start_clock: formatClock(cursor),
						end_clock: endClock,
						duration_seconds: duration,
						home_lineup: homeLineup,
						away_lineup: awayLineup,
						home_pts: homeScore - cumulativeScore.get(home.entityId),
						away_pts: awayScore - cumulativeScore.get(away.entityId),
						possessions: null,
					});
				}
			cumulativeScore.set(home.entityId, homeScore);
			cumulativeScore.set(away.entityId, awayScore);
			cursor = endSeconds;
		};
		for (const seconds of clocks) {
			const atClock = (period.events || []).filter((event) => parseClock(event.clock) === seconds);
			const boundaryScoreEvent = [...atClock].reverse().find((event) => event.scores);
			const scoreSnapshot = boundaryScoreEvent?.scores;
			const substitutionRows = atClock.filter((event) => event.eventType === 'substitution' && ['in', 'out'].includes(event.eventSubType));
			if (atClock.some((event) => ['2pt', '3pt', 'freeThrow'].includes(String(event.eventType || '').toLowerCase()) && event.success === true)) sameClockScoringBoundaries++;
			appendStint(seconds, scoreSnapshot, formatClock(seconds));
			for (const entityId of [home.entityId, away.entityId]) {
				const teamRows = substitutionRows.filter((event) => String(event.entityId) === String(entityId));
				const lineup = stintLineups.get(entityId);
				const outgoing = teamRows.filter((event) => event.eventSubType === 'out').map((event) => String(event.personId));
				const incoming = teamRows.filter((event) => event.eventSubType === 'in').map((event) => String(event.personId));
				for (const personId of outgoing) lineup.delete(personId);
				for (const personId of incoming) lineup.add(personId);
				if (lineup.size !== 5) throw new Error(`${selected.label}: candidate lineup left five-player state at period ${period.periodId}, clock ${formatClock(seconds)}`);
			}
		}
		const finalEvent = [...(period.events || [])].reverse().find((event) => event.scores);
		appendStint(0, finalEvent?.scores, '00:00');
		}
		const gameStints = scratchStints.slice(candidateStart);
		const stintHomePoints = gameStints.reduce((sum, stint) => sum + stint.home_pts, 0);
		const stintAwayPoints = gameStints.reduce((sum, stint) => sum + stint.away_pts, 0);
		const stintDuration = gameStints.reduce((sum, stint) => sum + stint.duration_seconds, 0);
		const expectedDuration = periodData.reduce((sum, period) => sum + (period.isOvertime || Number(period.periodId) > 4 ? 300 : 600), 0);
		stintCandidateAudit = {
			candidateStints: gameStints.length,
			stintHomePoints: stintHomePoints,
			stintAwayPoints: stintAwayPoints,
			stintScoreMatches: stintHomePoints === scheduleHomeScore && stintAwayPoints === scheduleAwayScore,
			expectedDurationSeconds: expectedDuration,
			stintDurationSeconds: stintDuration,
			durationMatches: stintDuration === expectedDuration,
			allStintsFiveOnFive: gameStints.every((stint) => stint.home_lineup.length === 5 && stint.away_lineup.length === 5),
			sameClockScoringBoundaries,
			possessionsAccepted: false,
		};
	}
	const uniqueIds = new Set(events.map((event) => event.eventId).filter(Boolean));
	const actors = new Set(events.map((event) => event.personId).filter(Boolean));
	const withActorId = events.filter((event) => event.personId).length;
	const substitutionsIn = events.filter((event) => event.eventType === 'substitution' && event.eventSubType === 'in').length;
	const substitutionsOut = events.filter((event) => event.eventType === 'substitution' && event.eventSubType === 'out').length;
	const scoreByEntity = new Map([[home.entityId, 0], [away.entityId, 0]]);
	const playerPoints = new Map();
	let snapshotDisagreements = 0;
	let clockOrderViolations = 0;
	const clockOrderViolationDetails = [];
	const periodScoreDisagreements = [];
	let scoreEvents = 0;
	for (const period of periodData) {
		let previousClock = Infinity;
		const periodScore = new Map([[home.entityId, 0], [away.entityId, 0]]);
		for (let eventIndex = 0; eventIndex < (period.events || []).length; eventIndex++) {
			const event = period.events[eventIndex];
			const seconds = parseClock(event.clock);
			if (seconds !== null && seconds > previousClock) {
				clockOrderViolations++;
				clockOrderViolationDetails.push({ periodId: period.periodId, eventIndex, previousClock: period.events[eventIndex - 1]?.clock, clock: event.clock, eventType: event.eventType, description: event.desc || event.description || null });
			}
			if (seconds !== null) previousClock = seconds;
			const type = String(event.eventType || '').toLowerCase();
			const points = type === '3pt' ? 3 : type === '2pt' ? 2 : type === 'freethrow' ? 1 : 0;
			if (points && event.success === true) {
				scoreEvents++;
				if (scoreByEntity.has(event.entityId)) {
					scoreByEntity.set(event.entityId, scoreByEntity.get(event.entityId) + points);
					periodScore.set(event.entityId, periodScore.get(event.entityId) + points);
					if (event.personId) playerPoints.set(event.personId, (playerPoints.get(event.personId) || 0) + points);
				}
			}
			if (event.scores) {
				for (const [entityId, score] of Object.entries(event.scores)) {
					if (scoreByEntity.has(entityId) && Number(score) !== scoreByEntity.get(entityId)) snapshotDisagreements++;
				}
			}
		}
		for (const team of [home, away]) {
			const providerPeriodScore = Number(period.teamScore?.[team.entityId]);
			if (Number.isFinite(providerPeriodScore) && providerPeriodScore !== periodScore.get(team.entityId)) {
				periodScoreDisagreements.push({ periodId: period.periodId, team: team.name, provider: providerPeriodScore, reconstructed: periodScore.get(team.entityId) });
			}
		}
	}
	const providerHomeScore = Number(home?.score);
	const providerAwayScore = Number(away?.score);
	if (providerHomeScore !== scheduleHomeScore || providerAwayScore !== scheduleAwayScore) {
		throw new Error(`${selected.label}: provider final score does not match local schedule`);
	}
	if (scoreByEntity.get(home.entityId) !== scheduleHomeScore || scoreByEntity.get(away.entityId) !== scheduleAwayScore) {
		throw new Error(`${selected.label}: made shots and free throws do not reconstruct schedule final score`);
	}
	const boxRows = boxRowsForGame.all(`F2026_${scheduled.game_public_id}`);
	const boxByName = new Map(boxRows.map((row) => [normalizeName(row.player_name), Number(row.pts || 0)]));
	const actorNames = new Map();
	for (const event of events) if (event.personId && event.name) actorNames.set(event.personId, event.name);
	const nameMatches = [...actorNames.values()].filter((name) => boxByName.has(normalizeName(name))).length;
	const boxRowsWithStarterFlag = boxRows.filter((row) => String(row.start_position || '').trim().length > 0).length;
	let scorerMatches = 0;
	let scorerMismatches = 0;
	for (const [personId, points] of playerPoints) {
		const name = actorNames.get(personId);
		const boxPoints = boxByName.get(normalizeName(name));
		if (boxPoints === undefined) continue;
		if (boxPoints === points) scorerMatches++;
		else scorerMismatches++;
	}
	const row = {
		label: selected.label,
		gameId: `F2026_${scheduled.game_public_id}`,
		providerFixtureId: fixtureId,
		date: scheduled.time,
		teams: { home: scheduled.team_a_name_en, away: scheduled.team_b_name_en },
		score: { home: scheduleHomeScore, away: scheduleAwayScore },
		isOvertime: Boolean(scheduled.overtime),
		periodCount: periodData.length,
		periodIds: periodData.map((period) => period.periodId),
		overtimePeriodIds: periodData.filter((period) => period.isOvertime).map((period) => period.periodId),
		eventCount: events.length,
		uniqueEventIds: uniqueIds.size,
		uniqueActors: actors.size,
		eventsWithActorId: withActorId,
		substitutionIn: substitutionsIn,
		substitutionOut: substitutionsOut,
		clockOrderViolations,
		clockOrderViolationDetails,
		scoreSnapshotDisagreements: snapshotDisagreements,
		periodScoreDisagreements,
		reconstructedScore: { home: scoreByEntity.get(home.entityId), away: scoreByEntity.get(away.entityId) },
		scoreEvents,
		boxRosterRows: boxRows.length,
		boxRosterRowsWithStarterFlag: boxRowsWithStarterFlag,
		officialWidgetRosterRows: providerRoster.length,
		officialStarterCounts: { home: homeStarters.length, away: awayStarters.length },
		starterSeedSource: 'official Sportradar widget statistics tab; validated by extractKorisliigaWidgetStarterContext',
		officialStarterIdsObservedInPbp: {
			home: homeStarters.filter((row) => pbpPersonIds.has(row.id)).length,
			away: awayStarters.filter((row) => pbpPersonIds.has(row.id)).length,
		},
		pbpActorIdsInOfficialWidgetRoster: [...pbpPersonIds].filter((personId) => statisticsPersonIds.has(personId)).length,
		teamEventBoxAudit,
		eventBoxMetricsMatched,
		eventBoxMetricsCompared: eventBoxMetricPairs.length,
		possessionCandidate: {
			status: eventFlowPossessions.status,
			sourceClockOrderClean: clockOrderViolations === 0,
			counts: { home: eventFlowPossessions.counts[home.entityId], away: eventFlowPossessions.counts[away.entityId] },
			boxFormulaProxy: boxPossessionsProxy,
			differenceFromBoxProxy: {
				home: Number((eventFlowPossessions.counts[home.entityId] - boxPossessionsProxy.home).toFixed(2)),
				away: Number((eventFlowPossessions.counts[away.entityId] - boxPossessionsProxy.away).toFixed(2)),
			},
			diagnostics: eventFlowPossessions.diagnostics,
			providerPossessionFields: [],
			acceptedAsMeasured: false,
		},
		providerPossessionFields: providerEventFields.filter((field) => /possess/i.test(field)),
		providerCorrectionFields: providerEventFields.filter((field) => /revision|version|updated|deleted|tombstone|supersed/i.test(field)),
		correctionRecheck,
		substitutionGroupCount: substitutionGroups.length,
		invalidSubstitutionGroups,
		actorNamesMatchingBoxRoster: nameMatches,
		scoringPlayersWithExactBoxPointMatch: scorerMatches,
		scoringPlayerPointMismatches: scorerMismatches,
		integrityChecksPassed: uniqueIds.size === events.length && snapshotDisagreements === 0 && periodScoreDisagreements.length === 0 && scorerMismatches === 0,
		clockOrderClean: clockOrderViolations === 0,
		substitutionEventsBalanced: substitutionsIn === substitutionsOut,
		lineupTransitionGroupsValid: invalidSubstitutionGroups.length === 0,
		lineupExposureAudit,
		stintCandidateAudit,
	};
	if (!row.integrityChecksPassed) throw new Error(`${selected.label}: event identity, score snapshot, or scoring-player reconciliation failed: ${JSON.stringify(row)}`);
	report.games.push(row);
	captureManifest.files[`${selected.label}-default.json`] = { bytes: defaultBytes.length, sha256: sha256(defaultBytes), providerFixtureId: fixtureId };
	captureManifest.files[`${selected.label}-pbp.json`] = { bytes: pbpBytes.length, sha256: sha256(pbpBytes), providerFixtureId: fixtureId, eventCount: events.length };
	captureManifest.files[`${selected.label}-statistics.json`] = { bytes: statisticsBytes.length, sha256: sha256(statisticsBytes), providerFixtureId: fixtureId, starterCount: homeStarters.length + awayStarters.length };
}

db.close();
report.totals = {
	games: report.games.length,
	events: report.games.reduce((sum, game) => sum + game.eventCount, 0),
	uniqueEventIds: report.games.reduce((sum, game) => sum + game.uniqueEventIds, 0),
	actorNameMatches: report.games.reduce((sum, game) => sum + game.actorNamesMatchingBoxRoster, 0),
	scoringPlayersWithExactBoxPointMatch: report.games.reduce((sum, game) => sum + game.scoringPlayersWithExactBoxPointMatch, 0),
	scoringPlayerPointMismatches: report.games.reduce((sum, game) => sum + game.scoringPlayerPointMismatches, 0),
	clockOrderViolations: report.games.reduce((sum, game) => sum + game.clockOrderViolations, 0),
	scoreSnapshotDisagreements: report.games.reduce((sum, game) => sum + game.scoreSnapshotDisagreements, 0),
	substitutionIn: report.games.reduce((sum, game) => sum + game.substitutionIn, 0),
	substitutionOut: report.games.reduce((sum, game) => sum + game.substitutionOut, 0),
	starterSeedsVerified: report.games.filter((game) => game.officialStarterCounts.home === 5 && game.officialStarterCounts.away === 5).length,
	providerPbpActorIdsResolvedByWidgetRoster: report.games.reduce((sum, game) => sum + game.pbpActorIdsInOfficialWidgetRoster, 0),
	invalidLineupTransitionGroups: report.games.reduce((sum, game) => sum + game.invalidSubstitutionGroups.length, 0),
	eventBoxMetricsMatched: report.games.reduce((sum, game) => sum + game.eventBoxMetricsMatched, 0),
	eventBoxMetricsCompared: report.games.reduce((sum, game) => sum + game.eventBoxMetricsCompared, 0),
};
const rechecks = report.games.map((game) => game.correctionRecheck).filter(Boolean);
report.correctionRechecks = {
	games: rechecks.length,
	eventContentUnchanged: rechecks.filter((item) => item.pbpContentUnchanged).length,
	statisticsTabsUnchanged: rechecks.filter((item) => item.statisticsTabSemanticallyUnchanged).length,
	eventRowsAdded: rechecks.reduce((sum, item) => sum + item.addedEventIds.length, 0),
	eventRowsMissing: rechecks.reduce((sum, item) => sum + item.missingEventIds.length, 0),
	eventRowsChanged: rechecks.reduce((sum, item) => sum + item.changedEventIds.length, 0),
	limitation: 'Unchanged snapshots at this recheck do not establish provider correction/deletion semantics or prove that prior versions are available from the provider.',
};
const exposureAudits = report.games.map((game) => game.lineupExposureAudit).filter(Boolean);
const allExposureComparisons = exposureAudits.flatMap((audit) => audit.comparisons);
report.totals.lineupExposure = {
	cleanGames: exposureAudits.length,
	playerComparisons: allExposureComparisons.length,
	withinThirtySeconds: allExposureComparisons.filter((person) => Math.abs(person.differenceSeconds) <= 30).length,
	meanAbsoluteDifferenceSeconds: allExposureComparisons.length ? Number((allExposureComparisons.reduce((sum, person) => sum + Math.abs(person.differenceSeconds), 0) / allExposureComparisons.length).toFixed(2)) : null,
	maxAbsoluteDifferenceSeconds: allExposureComparisons.length ? Math.max(...allExposureComparisons.map((person) => Math.abs(person.differenceSeconds))) : null,
};
report.totals.scratchStints = {
	games: new Set(scratchStints.map((stint) => stint.gameId)).size,
	stints: scratchStints.length,
	gamesMatchingScore: report.games.filter((game) => game.stintCandidateAudit?.stintScoreMatches).length,
	gamesMatchingDuration: report.games.filter((game) => game.stintCandidateAudit?.durationMatches).length,
	allStintsFiveOnFive: scratchStints.every((stint) => stint.home_lineup.length === 5 && stint.away_lineup.length === 5),
	possessionsAccepted: false,
};
const possessionComparisons = report.games.flatMap((game) => ['home', 'away'].map((side) => ({
	game: game.label,
	side,
	difference: game.possessionCandidate.differenceFromBoxProxy[side],
	clockOrderClean: game.possessionCandidate.sourceClockOrderClean,
})));
const cleanClockPossessionComparisons = possessionComparisons.filter((row) => row.clockOrderClean);
const meanAbsoluteDifference = (rows) => Number((rows.reduce((sum, row) => sum + Math.abs(row.difference), 0) / rows.length).toFixed(2));
const maximumAbsoluteDifference = (rows) => Number(Math.max(...rows.map((row) => Math.abs(row.difference))).toFixed(2));
report.totals.possessionCandidateComparison = {
	teamGameRows: possessionComparisons.length,
	meanAbsoluteDifferenceFromBoxProxy: meanAbsoluteDifference(possessionComparisons),
	maximumAbsoluteDifferenceFromBoxProxy: maximumAbsoluteDifference(possessionComparisons),
	cleanClockTeamGameRows: cleanClockPossessionComparisons.length,
	cleanClockMeanAbsoluteDifferenceFromBoxProxy: meanAbsoluteDifference(cleanClockPossessionComparisons),
	cleanClockMaximumAbsoluteDifferenceFromBoxProxy: maximumAbsoluteDifference(cleanClockPossessionComparisons),
	teamGameRowsWithinOneOfBoxProxy: possessionComparisons.filter((row) => Math.abs(row.difference) <= 1).length,
	teamGameRowsWithinTwoOfBoxProxy: possessionComparisons.filter((row) => Math.abs(row.difference) <= 2).length,
	unresolvedSequences: report.games.reduce((sum, game) => sum + game.possessionCandidate.diagnostics.unresolvedSequences.length, 0),
	closedAtPeriodEnd: report.games.reduce((sum, game) => sum + game.possessionCandidate.diagnostics.closedAtPeriodEnd, 0),
	unmatchedDefensiveRebounds: report.games.reduce((sum, game) => sum + game.possessionCandidate.diagnostics.unmatchedDefensiveReboundDetails.length, 0),
	exceptionFreeThrowsExcluded: report.games.reduce((sum, game) => sum + game.possessionCandidate.diagnostics.exceptionFreeThrowsExcluded, 0),
	andOneFreeThrowsSuppressed: report.games.reduce((sum, game) => sum + game.possessionCandidate.diagnostics.andOneFreeThrowsSuppressed, 0),
	acceptedAsMeasured: false,
};
const repeatedProviderPersonIds = [...providerPersonGames.entries()].filter(([, labels]) => labels.size > 1);
const providerIdNameConflicts = [...providerPersonNames.entries()].filter(([, names]) => names.size > 1).map(([personId, names]) => ({ personId, names: [...names] }));
report.providerIdentity = {
	uniqueWidgetPersonIdsInStatisticsRosters: providerPersonGames.size,
	personIdsPresentInMultipleSampleGames: repeatedProviderPersonIds.length,
	repeatedPersonIdsWithGameCounts: repeatedProviderPersonIds.map(([personId, labels]) => ({ personId, name: [...(providerPersonNames.get(personId) || [])][0] || null, gameCount: labels.size, games: [...labels] })),
	providerIdsWithConflictingNames: providerIdNameConflicts,
	localBoxDatabaseStarterFlags: report.games.reduce((sum, game) => sum + game.boxRosterRowsWithStarterFlag, 0),
};
report.possessionEventSemantics = {
	observedEventTypeSubtypes: Object.fromEntries([...possessionRelevantEventCounts.entries()].sort(([left], [right]) => left.localeCompare(right))),
	providerPossessionFields: [],
	interpretation: 'The stream has events needed for a separately specified possession-flow candidate, but possession boundaries are not provider-labelled. Final free-throw and live-ball exception rules must be audited; these event counts are not accepted possessions.',
};
report.conclusion = 'The official Sportradar widget supplied detailed, score-reconcilable PBP for all eight exact schedule fixtures, and its separate statistics tab supplies five explicit starters per side with provider person IDs that match every PBP actor ID in the sample. For the six games with clean starter-seeded substitution transitions and clock order, candidate on-court exposure reconciles to official player minutes for 117/117 player-game rows within 30 seconds (mean absolute difference below one second; maximum five seconds). Four substitution groups across two games fail the lineup-state check, and October 24 also has one clock-order anomaly. A separately labelled event-flow possession candidate differs from the box-score formula proxy by a mean absolute 0.60 possessions per team-game (0.53 on clean-clock rows), with two unresolved sequences, no unmatched defensive rebounds after missed one-shot/and-one FT handling, four exception FTs excluded, and 17 period-end closures. This is diagnostic agreement only: the box formula is not independent truth, provider possession boundaries are absent, and the candidate is not accepted as measured. One live ETL retrieval of the September 29 fixture succeeded (509 events plus statistics tab); possession truth and correction/deletion behavior remain unverified.';
captureManifest.games = report.games.map(({ label, gameId, providerFixtureId, date, teams, score, periodCount, eventCount }) => ({ label, gameId, providerFixtureId, date, teams, score, periodCount, eventCount }));
const scratchStintsBytes = Buffer.from(`${JSON.stringify({
	artifact: 'korisliiga-widget-scratch-stints-v1',
	generatedAt: new Date().toISOString(),
	note: 'Diagnostic only. Stints are constructed from official widget starter flags and same-clock substitution groups. Possessions are deliberately null. No canonical database or D1 write occurred.',
	stints: scratchStints,
}, null, 2)}\n`);
const scratchStintsPath = path.join(captureRoot, 'candidate-stints.json');
await writeFile(scratchStintsPath, scratchStintsBytes);
captureManifest.files['candidate-stints.json'] = { bytes: scratchStintsBytes.length, sha256: sha256(scratchStintsBytes), records: scratchStints.length, purpose: 'ignored diagnostic candidate; not canonical ETL output' };
report.scratchCandidate = {
	path: 'basketball-data/data/raw/provider-native-captures/korisliiga-widget-sample-2026-11-30/candidate-stints.json',
	sha256: sha256(scratchStintsBytes),
	stints: scratchStints.length,
	canonicalDatabaseModified: false,
	remoteD1Modified: false,
};
await writeFile(path.join(captureRoot, 'manifest.json'), `${JSON.stringify(captureManifest, null, 2)}\n`);
await mkdir(path.dirname(reportPath), { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ reportPath, captureManifestPath: path.join(captureRoot, 'manifest.json'), totals: report.totals, games: report.games.map(({ label, eventCount, periodCount, actorNamesMatchingBoxRoster, scoringPlayersWithExactBoxPointMatch, stintCandidateAudit }) => ({ label, eventCount, periodCount, actorNamesMatchingBoxRoster, scoringPlayersWithExactBoxPointMatch, stintCandidateAudit })) }, null, 2));
