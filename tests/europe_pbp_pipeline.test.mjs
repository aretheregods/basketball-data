import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EuropeScraper } from '../src/scrapers/europe/europe.mjs';
import { EuroleaguePbpHarvester } from '../src/scrapers/europe/pbp/EuroleaguePbpHarvester.mjs';
import { AcbPbpHarvester } from '../src/scrapers/europe/pbp/AcbPbpHarvester.mjs';
import { LnbPbpHarvester } from '../src/scrapers/europe/pbp/LnbPbpHarvester.mjs';
import { LbaPbpHarvester } from '../src/scrapers/europe/pbp/LbaPbpHarvester.mjs';
import { GblPbpHarvester } from '../src/scrapers/europe/pbp/GblPbpHarvester.mjs';
import { BblPbpHarvester } from '../src/scrapers/europe/pbp/BblPbpHarvester.mjs';
import { AbaPbpHarvester } from '../src/scrapers/europe/pbp/AbaPbpHarvester.mjs';
import { BnxtPbpHarvester } from '../src/scrapers/europe/pbp/BnxtPbpHarvester.mjs';
import { KorisliigaPbpHarvester } from '../src/scrapers/europe/pbp/KorisliigaPbpHarvester.mjs';
import {
	calculateGameSecondsRemaining,
	parseEuroClock,
	readEuroleagueSubDirectionStarters,
	transformEuroleaguePbp
} from '../src/scrapers/europe/pbp/EuroleaguePbpTransformer.mjs';
import {
	parseAcbClock,
	normalizeAcbAction,
	transformAcbPbp
} from '../src/scrapers/europe/pbp/AcbPbpTransformer.mjs';
import {
	parseLnbClock,
	normalizeLnbAction,
	transformLnbPbp
} from '../src/scrapers/europe/pbp/LnbPbpTransformer.mjs';
import {
	parseLbaClock,
	normalizeLbaAction,
	transformLbaPbp
} from '../src/scrapers/europe/pbp/LbaPbpTransformer.mjs';
import {
	parseGblClock,
	normalizeGblAction,
	transformGblPbp
} from '../src/scrapers/europe/pbp/GblPbpTransformer.mjs';
import {
	parseBblClock,
	normalizeBblAction,
	transformBblPbp
} from '../src/scrapers/europe/pbp/BblPbpTransformer.mjs';
import {
	parseAbaClock,
	normalizeAbaAction,
	transformAbaPbp
} from '../src/scrapers/europe/pbp/AbaPbpTransformer.mjs';
import {
	bnxtActionPeriod,
	parseBnxtClock,
	normalizeBnxtAction,
	transformBnxtPbp
} from '../src/scrapers/europe/pbp/BnxtPbpTransformer.mjs';
import {
	bnxtLeagueClock,
	bnxtLeagueStartingLineups,
	fetchBnxtLeaguePbp,
	mapBnxtLeagueAction,
	mapBnxtLeagueActions
} from '../src/scrapers/europe/harvesters/BnxtLeaguePbp.mjs';
import {
	parseKorisliigaClock,
	normalizeKorisliigaAction,
	extractKorisliigaWidgetStarterContext,
	transformKorisliigaPbp
} from '../src/scrapers/europe/pbp/KorisliigaPbpTransformer.mjs';
import { extractStage } from '../src/stages/1-extract.mjs';
import { classifyPbpArchive, transformStage } from '../src/stages/2-transform.mjs';
import { loadStage, initDatabase } from '../src/stages/3-load.mjs';
import { AuditEngine } from '../src/audit/AuditEngine.mjs';

process.env.NODE_ENV = 'test';

test('PBP archive dispositions distinguish detailed events, period summaries, and unusable payloads', () => {
	const timestamp = '2026-11-27T00:00:00.000Z';
	assert.deepEqual(classifyPbpArchive('N2026_1', { source: 'period_scores' }, 0, timestamp), {
		game_id: 'N2026_1', source: 'period_scores', transform_version: 'stage2-v1', completeness: 'summary_only',
		event_count: 0, event_sha256: null, updated_at: timestamp,
	});
	assert.equal(classifyPbpArchive('E2026_1', {}, 5, timestamp).completeness, 'detailed');
	assert.equal(classifyPbpArchive('F2026_1', { source: 'provider-feed' }, 0, timestamp).completeness, 'unavailable');
});

const league = 'europe_pbp_test';
const year = '2024';

const testRawDir = path.resolve(`data/raw/${league}/pbp/${year}`);
const testTransformedDir = path.resolve(`data/transformed/${league}/pbp/${year}`);
let testDatabaseDirectory;
let testDbPath;

test('Stage 1 retries empty European PBP fallback cache and replaces it with populated quarter rows', async () => {
	const gameId = 'E2024_999';
	const directory = path.resolve(`data/raw/${league}/pbp/euroleague/${year}`);
	await fs.mkdir(directory, { recursive: true });
	const cachePath = path.join(directory, `${gameId}.json`);
	await fs.writeFile(cachePath, JSON.stringify({ seasonCode: 'E2024', pbp: { Rows: [], FirstQuarter: [] } }));
	const scraper = new EuropeScraper({ competitions: 'euroleague', boxscoreType: 'pbp' });
	scraper.getSeasonGameSlugs = async function() {
		this.gameSlugs = [gameId];
		return this;
	};
	let calls = 0;
	scraper.fetchPbp = async () => {
		calls++;
		return { seasonCode: 'E2024', pbp: { FirstQuarter: [{ NUMBEROFPLAY: 1, PERIOD: 1, MARKERTIME: '09:00', PLAYTYPE: '2FGA' }] } };
	};
	await extractStage(scraper, league, year, { type: 'pbp', competitions: 'euroleague' });
	const cached = JSON.parse(await fs.readFile(cachePath, 'utf8'));
	assert.equal(calls, 1, 'an empty fallback must not suppress a provider retry');
	assert.equal(cached.pbp.FirstQuarter.length, 1, 'the populated response must replace the stale empty fallback');
});

test.before(async () => {
	testDatabaseDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'europe-pbp-pipeline-db-'));
	testDbPath = path.join(testDatabaseDirectory, 'EUROLEAGUE.sqlite');
	await fs.rm(testRawDir, { recursive: true, force: true });
	await fs.rm(testTransformedDir, { recursive: true, force: true });
});

test.after(async () => {
	await fs.rm(testRawDir, { recursive: true, force: true });
	await fs.rm(testTransformedDir, { recursive: true, force: true });
	await fs.rm(testDatabaseDirectory, { recursive: true, force: true });
});

test('EuroLeague, ACB, LNB, LBA, GBL, BBL & ABA PBP Clock and Helper Unit Tests', async (t) => {
	await t.test('parseEuroClock, parseAcbClock, parseLnbClock, parseLbaClock, parseGblClock, parseBblClock and parseAbaClock should parse clock string MM:SS into remaining period seconds', () => {
		assert.equal(parseEuroClock(null, '10:00'), 600);
		assert.equal(parseEuroClock(null, '08:45'), 525);
		assert.equal(parseEuroClock(null, '00:00'), 0);

		assert.equal(parseAcbClock('10:00'), 600);
		assert.equal(parseAcbClock('09:45'), 585);
		assert.equal(parseAcbClock('00:00'), 0);

		assert.equal(parseLnbClock('10:00'), 600);
		assert.equal(parseLnbClock('09:45'), 585);
		assert.equal(parseLnbClock('00:00'), 0);

		assert.equal(parseLbaClock('10:00'), 600);
		assert.equal(parseLbaClock('09:45'), 585);
		assert.equal(parseLbaClock('00:00'), 0);

		assert.equal(parseGblClock('10:00'), 600);
		assert.equal(parseGblClock('09:45'), 585);
		assert.equal(parseGblClock('00:00'), 0);

		assert.equal(parseBblClock('00:10:00'), 600);
		assert.equal(parseBblClock('00:09:45'), 585);
		assert.equal(parseBblClock('09:45'), 585);
		assert.equal(parseBblClock('00:00'), 0);

		assert.equal(parseAbaClock('00:10:00'), 600);
		assert.equal(parseAbaClock('00:09:45'), 585);
		assert.equal(parseAbaClock('09:45'), 585);
		assert.equal(parseAbaClock('00:00'), 0);

		assert.equal(parseBnxtClock('00:10:00'), 600);
		assert.equal(parseBnxtClock('00:09:40'), 580);
		assert.equal(parseBnxtClock('09:40'), 580);
		assert.equal(parseBnxtClock('00:00'), 0);

		assert.equal(parseKorisliigaClock('00:10:00'), 600);
		assert.equal(parseKorisliigaClock('00:09:50'), 590);
		assert.equal(parseKorisliigaClock('09:50'), 590);
		assert.equal(parseKorisliigaClock('00:00'), 0);
	});

	await t.test('normalizeAbaAction should map English and Serbo-Croatian event descriptions to standard event codes', () => {
		assert.equal(normalizeAbaAction('Filip Rebraca 3pt made'), '3FGM');
		assert.equal(normalizeAbaAction('Trojka pogođena'), '3FGM');
		assert.equal(normalizeAbaAction('3pt miss'), '3FGA');
		assert.equal(normalizeAbaAction('Trojka promašena'), '3FGA');
		assert.equal(normalizeAbaAction('2pt made'), '2FGM');
		assert.equal(normalizeAbaAction('Dvojka pogođena'), '2FGM');
		assert.equal(normalizeAbaAction('Zakucavanje'), '2FGM');
		assert.equal(normalizeAbaAction('Free throw made'), 'FTM');
		assert.equal(normalizeAbaAction('Slobodno bacanje pogođeno'), 'FTM');
		assert.equal(normalizeAbaAction('Offensive rebound'), 'ORB');
		assert.equal(normalizeAbaAction('Skok u napadu'), 'ORB');
		assert.equal(normalizeAbaAction('Defensive rebound'), 'DRB');
		assert.equal(normalizeAbaAction('Skok u odbrani'), 'DRB');
		assert.equal(normalizeAbaAction('Turnover'), 'TOV');
		assert.equal(normalizeAbaAction('Izgubljena lopta'), 'TOV');
		assert.equal(normalizeAbaAction('Steal'), 'STL');
		assert.equal(normalizeAbaAction('Osvojena lopta'), 'STL');
		assert.equal(normalizeAbaAction('Personal foul'), 'FOUL');
		assert.equal(normalizeAbaAction('Lična greška'), 'FOUL');
		assert.equal(normalizeAbaAction('Block'), 'BLK');
		assert.equal(normalizeAbaAction('Blokada'), 'BLK');
		assert.equal(normalizeAbaAction('Substitution in'), 'SUB');
		assert.equal(normalizeAbaAction('Izmena'), 'SUB');
	});

	await t.test('normalizeBblAction should map BBL action types, success flags, qualifiers, and German descriptions to standard event codes', () => {
		assert.equal(normalizeBblAction('THREE_POINT_THROW', true), '3FGM');
		assert.equal(normalizeBblAction('THREE_POINT_THROW', false), '3FGA');
		assert.equal(normalizeBblAction('TWO_POINT_THROW', true), '2FGM');
		assert.equal(normalizeBblAction('TWO_POINT_THROW', false), '2FGA');
		assert.equal(normalizeBblAction('FREE_THROW', true), 'FTM');
		assert.equal(normalizeBblAction('FREE_THROW', false), 'FTA');
		assert.equal(normalizeBblAction('REBOUND', false, ['OFFENSIVE']), 'ORB');
		assert.equal(normalizeBblAction('REBOUND', false, ['DEFENSIVE']), 'DRB');
		assert.equal(normalizeBblAction('TURN_OVER'), 'TOV');
		assert.equal(normalizeBblAction('STEAL'), 'STL');
		assert.equal(normalizeBblAction('FOUL'), 'FOUL');
		assert.equal(normalizeBblAction('BLOCK'), 'BLK');
		assert.equal(normalizeBblAction('SUBSTITUTION'), 'SUB');
		assert.equal(normalizeBblAction('OTHER', false, [], 'Dreier getroffen'), '3FGM');
		assert.equal(normalizeBblAction('OTHER', false, [], 'Korbleger erfolgreich'), '2FGM');
		assert.equal(normalizeBblAction('OTHER', false, [], 'Offensiv-Rebound'), 'ORB');
	});

	await t.test('normalizeAcbAction should map Spanish event descriptions to standard event codes', () => {
		assert.equal(normalizeAcbAction('Canasta de 3 puntos de Kevin Punter'), '3FGM');
		assert.equal(normalizeAcbAction('Triple fallado por Jean Montero'), '3FGA');
		assert.equal(normalizeAcbAction('Canasta de 2 puntos'), '2FGM');
		assert.equal(normalizeAcbAction('Tiro libre anotado'), 'FTM');
		assert.equal(normalizeAcbAction('Rebote ofensivo'), 'ORB');
		assert.equal(normalizeAcbAction('Rebote defensivo'), 'DRB');
		assert.equal(normalizeAcbAction('Pérdida de balón'), 'TOV');
		assert.equal(normalizeAcbAction('Falta personal'), 'FOUL');
		assert.equal(normalizeAcbAction('Tapón de Tavares'), 'BLK');
		assert.equal(normalizeAcbAction('Cambio: Entra Montero'), 'SUB');
	});

	await t.test('normalizeLnbAction should map French event descriptions to standard event codes', () => {
		assert.equal(normalizeLnbAction('Tir à 3pts réussi par Mike James'), '3FGM');
		assert.equal(normalizeLnbAction('Tir à 3pts manqué'), '3FGA');
		assert.equal(normalizeLnbAction('Tir à 2pts réussi / Dunk'), '2FGM');
		assert.equal(normalizeLnbAction('Lancer franc réussi'), 'FTM');
		assert.equal(normalizeLnbAction('Lancer franc manqué'), 'FTA');
		assert.equal(normalizeLnbAction('Rebond offensif'), 'ORB');
		assert.equal(normalizeLnbAction('Rebond défensif'), 'DRB');
		assert.equal(normalizeLnbAction('Balle perdue'), 'TOV');
		assert.equal(normalizeLnbAction('Faute personnelle'), 'FOUL');
		assert.equal(normalizeLnbAction('Contre / Tir contré'), 'BLK');
		assert.equal(normalizeLnbAction('Changement : Élie Okobo entre sur le terrain'), 'SUB');
	});

	await t.test('normalizeLbaAction should map Italian event descriptions to standard event codes', () => {
		assert.equal(normalizeLbaAction('Tiro da 3 punti realizzato'), '3FGM');
		assert.equal(normalizeLbaAction('Tiro da 3 punti sbagliato'), '3FGA');
		assert.equal(normalizeLbaAction('Canestro da 2 punti'), '2FGM');
		assert.equal(normalizeLbaAction('Tiro libero realizzato'), 'FTM');
		assert.equal(normalizeLbaAction('Rimbalzo offensivo'), 'ORB');
		assert.equal(normalizeLbaAction('Rimbalzo difensivo'), 'DRB');
		assert.equal(normalizeLbaAction('Palla persa'), 'TOV');
		assert.equal(normalizeLbaAction('Fallo commesso'), 'FOUL');
		assert.equal(normalizeLbaAction('Stoppata data'), 'BLK');
		assert.equal(normalizeLbaAction('Ingresso'), 'SUB');
	});

	await t.test('normalizeGblAction should map English and Greek ESAKE event descriptions to standard event codes', () => {
		assert.equal(normalizeGblAction('(25) Alec PETERS performed a 3 points jump shot'), '3FGM');
		assert.equal(normalizeGblAction('Alec PETERS missed a 3 points jump shot'), '3FGA');
		assert.equal(normalizeGblAction('performed a 2 points lay-up'), '2FGM');
		assert.equal(normalizeGblAction('missed a 2 points jump shot'), '2FGA');
		assert.equal(normalizeGblAction('made a free throw'), 'FTM');
		assert.equal(normalizeGblAction('missed a free throw'), 'FTA');
		assert.equal(normalizeGblAction('offensive rebound'), 'ORB');
		assert.equal(normalizeGblAction('defensive rebound'), 'DRB');
		assert.equal(normalizeGblAction('bad pass / turnover'), 'TOV');
		assert.equal(normalizeGblAction('commited a personal foul'), 'FOUL');
		assert.equal(normalizeGblAction('blocked shot'), 'BLK');
		assert.equal(normalizeGblAction('entered the court'), 'SUB');
	});

	await t.test('normalizeBnxtAction should map BNXT action types, qualifiers, and descriptions to standard event codes', () => {
		assert.equal(normalizeBnxtAction('3PT', true), '3FGM');
		assert.equal(normalizeBnxtAction('3PT', false), '3FGA');
		assert.equal(normalizeBnxtAction('2PT', true), '2FGM');
		assert.equal(normalizeBnxtAction('2PT', false), '2FGA');
		assert.equal(normalizeBnxtAction('FREETHROW', true), 'FTM');
		assert.equal(normalizeBnxtAction('FREETHROW', false), 'FTA');
		assert.equal(normalizeBnxtAction('REBOUND', false, 'OFF'), 'ORB');
		assert.equal(normalizeBnxtAction('REBOUND', false, 'DEF'), 'DRB');
		assert.equal(normalizeBnxtAction('TURNOVER'), 'TOV');
		assert.equal(normalizeBnxtAction('STEAL'), 'STL');
		assert.equal(normalizeBnxtAction('FOUL'), 'FOUL');
		assert.equal(normalizeBnxtAction('BLOCK'), 'BLK');
		assert.equal(normalizeBnxtAction('SUBSTITUTION'), 'SUB');
		assert.equal(normalizeBnxtAction('', false, '', 'Pierre-Antoine Gillet 3pt jump shot made'), '3FGM');
		assert.equal(normalizeBnxtAction('', false, '', 'Substitution: Milan Samardzic in'), 'SUB');
	});

	await t.test('normalizeKorisliigaAction should map Korisliiga action types, Finnish descriptions, and qualifiers to standard event codes', () => {
		assert.equal(normalizeKorisliigaAction('3P', true), '3FGM');
		assert.equal(normalizeKorisliigaAction('3P', false), '3FGA');
		assert.equal(normalizeKorisliigaAction('2P', true), '2FGM');
		assert.equal(normalizeKorisliigaAction('2P', false), '2FGA');
		assert.equal(normalizeKorisliigaAction('1P', true), 'FTM');
		assert.equal(normalizeKorisliigaAction('1P', false), 'FTA');
		assert.equal(normalizeKorisliigaAction('LEVYPALLO', false, 'HYÖKK'), 'ORB');
		assert.equal(normalizeKorisliigaAction('LEVYPALLO', false, 'PUOL'), 'DRB');
		assert.equal(normalizeKorisliigaAction('MENETYS'), 'TOV');
		assert.equal(normalizeKorisliigaAction('RIISTO'), 'STL');
		assert.equal(normalizeKorisliigaAction('VIRHE'), 'FOUL');
		assert.equal(normalizeKorisliigaAction('TORJUNTA'), 'BLK');
		assert.equal(normalizeKorisliigaAction('VAIHTO'), 'SUB');
		assert.equal(normalizeKorisliigaAction('', false, '', 'Topias Palmi onnistunut 3p hypäri'), '3FGM');
		assert.equal(normalizeKorisliigaAction('', false, '', 'Vaihto: Tuomas Hirvonen sisään'), 'SUB');
	});

	await t.test('calculateGameSecondsRemaining should accurately calculate total game clock for FIBA regulation and OT', () => {
		// Q1 (Period 1): 10:00 remaining -> 3*600 + 600 = 2400
		assert.equal(calculateGameSecondsRemaining(1, 600), 2400);
		// Q4 (Period 4): 02:00 remaining -> 0*600 + 120 = 120
		assert.equal(calculateGameSecondsRemaining(4, 120), 120);
		// OT1 (Period 5): 03:00 remaining -> 180
		assert.equal(calculateGameSecondsRemaining(5, 180), 180);
	});
});

test('BNXT League PBP Harvester & Transformer Unit Tests', async (t) => {
	await t.test('BnxtPbpHarvester parseGameId should parse game codes and season years', () => {
		const harvester = new BnxtPbpHarvester();
		assert.deepEqual(harvester.parseGameId('filou-oostende-vs-spirou-basket-N2024_7161'), {
			competitionId: 'BNXT2024',
			seasonCode: 'BNXT2024',
			gameCode: '7161',
			seasonYear: '2024'
		});
		assert.deepEqual(harvester.parseGameId('N2025_7162', '2025'), {
			competitionId: 'BNXT2025',
			seasonCode: 'BNXT2025',
			gameCode: '7162',
			seasonYear: '2025'
		});
	});

	await t.test('transformBnxtPbp should normalize BNXT event stream and generate 5-on-5 stints', () => {
		const rawPayload = {
			seasonYear: '2024',
			competitionId: 'BNXT2024',
			actions: [
				{
					id: 1,
					period: 1,
					gameTime: "00:09:40",
					type: "THREE_POINT_MADE",
					isSuccessful: true,
					teamId: "OOS",
					playerId: "p-243",
					homeScore: 3,
					awayScore: 0,
					description: "Pierre-Antoine Gillet 3pt jump shot made"
				},
				{
					id: 2,
					period: 1,
					gameTime: "00:09:20",
					type: "SUBSTITUTION",
					teamId: "CHA",
					playerId: "p-301",
					subType: "IN",
					homeScore: 3,
					awayScore: 0,
					description: "Substitution: Milan Samardzic in"
				}
			]
		};

		const { events, stints } = transformBnxtPbp('N2024_7161', rawPayload);
		assert.equal(events.length, 2);
		assert.equal(events[0].event_type, '3FGM');
		assert.equal(events[0].competition_id, 'BNXT2024');
		assert.equal(events[0].is_scoring_play, 1);
		assert.equal(events[0].game_seconds_remaining, 2380);

		assert.equal(stints.length, 1);
		assert.equal(stints[0].period, 1);
		assert.equal(stints[0].duration_seconds, 20);
	});

	await t.test('period score summaries are retained as raw data but not misrepresented as play-by-play', () => {
		const result = transformBnxtPbp('N2027_11271', {
			seasonYear: '2027', competitionId: 'BNXT2027', source: 'period_scores',
			actions: [{ id: 1, period: 1, gameTime: '00:00', type: 'PERIOD_END', s1: 20, s2: 18 }],
		});
		assert.deepEqual(result, { events: [], stints: [] });
	});

	await t.test('bnxtLeagueClock converts the league elapsed clock to remaining period time', () => {
		assert.equal(bnxtLeagueClock(1, 0, 15), '09:45');
		assert.equal(bnxtLeagueClock(1, 10, 0), '00:00');
		assert.equal(bnxtLeagueClock(4, 9, 30), '00:30');
		assert.equal(bnxtLeagueClock(5, 0, 0), '05:00');
		assert.equal(bnxtLeagueClock(5, 4, 30), '00:30');
	});

	await t.test('mapBnxtLeagueAction maps the league event code stream', () => {
		assert.deepEqual(mapBnxtLeagueAction(1000, 3), { actionType: '3pt', success: true, subType: 'jumpshot' });
		assert.deepEqual(mapBnxtLeagueAction(1001, 1), { actionType: '2pt', success: false, subType: 'paint' });
		assert.deepEqual(mapBnxtLeagueAction(1002, 0), { actionType: 'rebound', success: false, subType: 'defensive' });
		assert.deepEqual(mapBnxtLeagueAction(1003, 0), { actionType: 'rebound', success: false, subType: 'offensive' });
		assert.equal(mapBnxtLeagueAction(1005, 20).actionType, 'turnover');
		assert.equal(mapBnxtLeagueAction(1007, 31).actionType, 'foul');
		assert.equal(mapBnxtLeagueAction(1006, 0).actionType, 'foulon');
		assert.equal(mapBnxtLeagueAction(1011, 0), null);
	});

	await t.test('fetchBnxtLeaguePbp reads the league schedule, box score, and event feed', async () => {
		const requests = [];
		const fetchImpl = async (url) => {
			requests.push(String(url));
			if (String(url).includes('/schedule/find/9001')) {
				return { ok: true, json: async () => ({ data: { competition: { id: 25 }, competitors: [] } }) };
			}
			if (String(url).includes('/boxscore/game/25/9001')) {
				return { ok: true, json: async () => ({ data: [] }) };
			}
			if (String(url).includes('/film/game/25/9001')) {
				return { ok: true, json: async () => ({ data: [] }) };
			}
			return { ok: false, status: 404 };
		};
		const payload = await fetchBnxtLeaguePbp('9001', fetchImpl);
		assert.equal(payload.schedule.competition.id, 25);
		assert.deepEqual(payload.boxscore, []);
		assert.deepEqual(payload.events, []);
		assert.ok(requests.every((url) => url.includes('lang=en')));
		await assert.rejects(fetchBnxtLeaguePbp('9002', async () => ({ ok: false, status: 403 })), /HTTP 403/);
	});

	await t.test('BNXT league feed anchors periods and swaps the lineup on a substitution', () => {
		const team = (isHome) => ({
			is_home: isHome,
			team: { name: isHome ? 'Home' : 'Away' },
			players: Array.from({ length: isHome ? 6 : 5 }, (_, index) => ({
				starter: index < 5,
				player: { first_name: isHome ? 'Home' : 'Away', last_name: `Player${index + 1}` },
			})),
		});
		const data = {
			schedule: {
				competitors: [
					{ side: 1, finalScore: 4, period_scores: [{ period_id: 1, score: 4 }] },
					{ side: 2, finalScore: 2, period_scores: [{ period_id: 1, score: 2 }] },
				],
			},
			boxscore: [team(true), team(false)],
			events: [
				{
					period: 1, minute: 0, second: 20, event_code: 1011, event_subcode: 0,
					is_home: true, current_home_score: 0, current_away_score: 0,
					player: { first_name: 'Home', last_name: 'Player6' },
					player2: { first_name: 'Home', last_name: 'Player1' },
				},
				{
					period: 1, minute: 0, second: 30, event_code: 1000, event_subcode: 1,
					is_home: true, current_home_score: 2, current_away_score: 0,
					player: { first_name: 'Home', last_name: 'Player6' }, x: 10, y: 20,
				},
				{
					period: 1, minute: 1, second: 0, event_code: 1000, event_subcode: 1,
					is_home: false, current_home_score: 2, current_away_score: 2,
					player: { first_name: 'Away', last_name: 'Player1' },
				},
				{
					period: 1, minute: 2, second: 0, event_code: 1000, event_subcode: 1,
					is_home: true, current_home_score: 4, current_away_score: 2,
					player: { first_name: 'Home', last_name: 'Player6' },
				},
				{
					// Older feeds zero the running score on the period-end row.
					period: 1, minute: 10, second: 0, event_code: 1101, event_subcode: 0,
					is_home: false, current_home_score: 0, current_away_score: 0,
				},
			],
		};
		const canonicalTeams = { homeTeamId: 'home-team', awayTeamId: 'away-team' };
		const aliases = new Map();
		for (const side of ['Home', 'Away']) {
			for (let index = 1; index <= 6; index++) aliases.set(`${side} Player${index}`.toLowerCase(), `${side.toLowerCase()}-${index}`);
		}
		const resolvePlayer = (teamId, alias) => aliases.get(String(alias).toLowerCase()) || null;

		assert.deepEqual(bnxtLeagueStartingLineups({ data }), {
			home: ['Home Player1', 'Home Player2', 'Home Player3', 'Home Player4', 'Home Player5'],
			away: ['Away Player1', 'Away Player2', 'Away Player3', 'Away Player4', 'Away Player5'],
		});
		const actions = mapBnxtLeagueActions({ data }, canonicalTeams);
		assert.equal(actions[0].actionType, 'period');
		assert.equal(actions[0].gameTime, '10:00');
		assert.equal(actions[0].s1, 0);
		assert.equal(actions.filter((action) => action.actionType === 'substitution').length, 2);

		const result = transformBnxtPbp('N2027_league', {
			seasonYear: '2027', competitionId: 'BNXT2027', source: 'bnxt_league', data,
		}, canonicalTeams, resolvePlayer);
		const fivePlayer = result.stints.filter((stint) => JSON.parse(stint.home_lineup_hash).length === 5 && JSON.parse(stint.away_lineup_hash).length === 5);
		assert.equal(fivePlayer.reduce((total, stint) => total + stint.duration_seconds, 0), 600);
		assert.equal(result.events.at(-1).home_score, 4);
		assert.equal(result.events.at(-1).away_score, 2);
		assert.equal(result.stints[0].start_clock, '10:00');
		const afterSubstitution = fivePlayer.find((stint) => JSON.parse(stint.home_lineup_hash).includes('home-6'));
		assert.ok(afterSubstitution, 'the substituting player must enter the lineup');
		assert.ok(!JSON.parse(afterSubstitution.home_lineup_hash).includes('home-1'));
		assert.equal(afterSubstitution.home_pts, 4);
		assert.equal(afterSubstitution.away_pts, 2);
	});

	await t.test('BNXT FIBA feed prefers display clock and anchors stint sides to the canonical game teams', () => {
		const canonicalTeams = { homeTeamId: 'home-team', awayTeamId: 'away-team' };
		const roster = (first, prefix) => Object.fromEntries(Array.from({ length: 5 }, (_, index) => [String(index + 1), {
			name: index === 0 ? first : `${prefix}${index + 1}`, starter: 1,
		}]));
		const result = transformBnxtPbp('N2027_fixture', {
			seasonYear: '2027', competitionId: 'BNXT2027', source: 'fiba_livestats',
			data: { tm: { '1': { pl: roster('A. Home', 'H') }, '2': { pl: roster('B. Away', 'A') } }, pbp: [
				{ gt: '00:11', clock: '00:11:60', period: 1, tno: 1, player: 'A. Home', actionType: '2pt', success: 1, s1: '2', s2: '0', actionNumber: 1 },
				{ gt: '00:09', clock: '00:09:80', period: 1, tno: 2, player: 'B. Away', actionType: '2pt', success: 1, s1: '2', s2: '2', actionNumber: 2 },
				{ gt: '00:08', clock: '00:08:70', period: 1, tno: 2, player: '', actionType: 'timeout', success: 1, s1: '2', s2: '2', actionNumber: 3 },
			] },
		}, canonicalTeams);
		assert.equal(result.events[0].seconds_remaining, 11);
		assert.equal(result.events[0].clock, '00:11');
		assert.equal(result.events[0].team_id, 'home-team');
		assert.equal(result.events[1].team_id, 'away-team');
		assert.equal(JSON.parse(result.stints[0].home_lineup_hash).includes('a. home'), true);
		assert.equal(JSON.parse(result.stints[0].away_lineup_hash).includes('b. away'), true);
	});

	await t.test('BNXT FIBA lineups seed from provider starters and carry over period breaks', () => {
		const teamRoster = (prefix) => Object.fromEntries(Array.from({ length: 6 }, (_, index) => [String(index + 1), {
			name: `${prefix}${index + 1}`, starter: index < 5 ? 1 : 0,
		}]));
		const result = transformBnxtPbp('N2027_starter_carry', {
			seasonYear: '2027', competitionId: 'BNXT2027', source: 'fiba_livestats',
			data: { tm: { '1': { pl: teamRoster('H') }, '2': { pl: teamRoster('A') } }, pbp: [
				{ gt: '10:00', period: 1, tno: 0, player: '', actionType: 'period', subType: 'start', actionNumber: 1 },
				{ gt: '09:00', period: 1, tno: 1, player: 'H1', actionType: '2pt', success: 1, s1: '2', s2: '0', actionNumber: 2 },
				{ gt: '05:00', period: 1, tno: 1, player: 'H1', actionType: 'substitution', subType: 'OUT', actionNumber: 3 },
				{ gt: '05:00', period: 1, tno: 1, player: 'H6', actionType: 'substitution', subType: 'IN', actionNumber: 4 },
				{ gt: '00:00', period: 1, tno: 0, player: '', actionType: 'period', subType: 'end', actionNumber: 5 },
				{ gt: '10:00', period: 2, tno: 0, player: '', actionType: 'period', subType: 'start', actionNumber: 6 },
				{ gt: '09:30', period: 2, tno: 1, player: 'H6', actionType: '2pt', success: 1, s1: '4', s2: '0', actionNumber: 7 },
			] } }, { homeTeamId: 'home-team', awayTeamId: 'away-team' });
		const secondPeriod = result.stints.find((stint) => stint.period === 2);
		assert.deepEqual(JSON.parse(secondPeriod.home_lineup_hash).sort(), ['h2', 'h3', 'h4', 'h5', 'h6']);
		assert.deepEqual(JSON.parse(secondPeriod.away_lineup_hash).sort(), ['a1', 'a2', 'a3', 'a4', 'a5']);
	});

	await t.test('BNXT FIBA starters resolve to canonical ids so substitutions change the lineup', () => {
		const roster = (prefix) => Object.fromEntries(Array.from({ length: 6 }, (_, index) => [String(index + 1), {
			name: `H. ${prefix}${index + 1}`, starter: index < 5 ? 1 : 0,
		}]));
		const aliases = new Map();
		for (const side of ['Home', 'Away']) {
			const teamId = side.toLowerCase();
			for (let index = 1; index <= 6; index++) aliases.set(`${teamId}|h. player${index}`, `${teamId}-${index}`);
		}
		const resolvePlayer = (teamId, alias) => aliases.get(`${teamId}|${String(alias).toLowerCase()}`) || null;
		const result = transformBnxtPbp('N2027_starter_ids', {
			seasonYear: '2027', competitionId: 'BNXT2027', source: 'fiba_livestats',
			data: { tm: { '1': { pl: roster('Player') }, '2': { pl: roster('Player') } }, pbp: [
				{ gt: '10:00', period: 1, tno: 1, player: '', actionType: 'period', subType: 'start', actionNumber: 1 },
				{ gt: '09:00', period: 1, tno: 1, player: 'H. Player1', actionType: '2pt', success: 1, s1: '2', s2: '0', actionNumber: 2 },
				{ gt: '05:00', period: 1, tno: 1, player: 'H. Player1', actionType: 'substitution', subType: 'OUT', actionNumber: 3 },
				{ gt: '05:00', period: 1, tno: 1, player: 'H. Player6', actionType: 'substitution', subType: 'IN', actionNumber: 4 },
				{ gt: '00:00', period: 1, tno: 0, player: '', actionType: 'period', subType: 'end', actionNumber: 5 },
				{ gt: '10:00', period: 2, tno: 0, player: '', actionType: 'period', subType: 'start', actionNumber: 6 },
			] } }, { homeTeamId: 'home', awayTeamId: 'away' }, resolvePlayer);
		const secondPeriod = result.stints.find((stint) => stint.period === 2);
		assert.deepEqual(JSON.parse(secondPeriod.home_lineup_hash).sort(), ['home-2', 'home-3', 'home-4', 'home-5', 'home-6']);
		assert.deepEqual(JSON.parse(secondPeriod.away_lineup_hash).sort(), ['away-1', 'away-2', 'away-3', 'away-4', 'away-5']);
	});

	await t.test('BNXT FIBA actor casing variants preserve one player identity across substitutions', () => {
		const roster = (prefix) => Object.fromEntries(Array.from({ length: 6 }, (_, index) => [String(index + 1), {
			name: index === 0 && prefix === 'H' ? 'J. Deloach' : `${prefix}${index + 1}`, starter: index < 5 ? 1 : 0,
		}]));
		const result = transformBnxtPbp('N2027_actor_casing', {
			seasonYear: '2027', competitionId: 'BNXT2027', source: 'fiba_livestats',
			data: { tm: { '1': { pl: roster('H') }, '2': { pl: roster('A') } }, pbp: [
				{ gt: '10:00', period: 1, tno: 1, player: '', actionType: 'period', subType: 'start', actionNumber: 1 },
				{ gt: '08:00', period: 1, tno: 1, player: 'J. DeLoach', actionType: '2pt', success: 1, s1: '2', s2: '0', actionNumber: 2 },
				{ gt: '06:00', period: 1, tno: 1, player: 'J. Deloach', actionType: 'substitution', subType: 'out', actionNumber: 3 },
				{ gt: '06:00', period: 1, tno: 1, player: 'H6', actionType: 'substitution', subType: 'in', actionNumber: 4 },
				{ gt: '00:00', period: 1, tno: 0, player: '', actionType: 'period', subType: 'end', actionNumber: 5 },
			] } });
		const postSubstitution = result.stints.find((stint) => stint.start_clock === '06:00' && stint.duration_seconds > 0);
		const lineup = JSON.parse(postSubstitution.home_lineup_hash);
		assert.equal(lineup.length, 5);
		assert.ok(!lineup.includes('j. deloach'));
		assert.ok(lineup.includes('h6'));
	});

	await t.test('BNXT FIBA lineup inference fails closed when provider starter count is not five', () => {
		const result = transformBnxtPbp('N2027_invalid_starters', {
			seasonYear: '2027', competitionId: 'BNXT2027', source: 'fiba_livestats',
			data: { tm: { '1': { pl: { 1: { name: 'H1', starter: 1 } } }, '2': { pl: { 1: { name: 'A1', starter: 1 } } } }, pbp: [
				{ gt: '10:00', period: 1, tno: 1, player: 'H1', actionType: '2pt', success: 1, s1: '2', s2: '0', actionNumber: 1 },
				{ gt: '09:00', period: 1, tno: 1, player: 'H2', actionType: '2pt', success: 1, s1: '4', s2: '0', actionNumber: 2 },
			] } }, { homeTeamId: 'home-team', awayTeamId: 'away-team' });
		assert.ok(result.stints.length > 0);
		assert.ok(result.stints.every((stint) => JSON.parse(stint.home_lineup_hash).length === 0 && JSON.parse(stint.away_lineup_hash).length === 0));
	});

	await t.test('FIBA LiveStats overtime periods continue past regulation instead of sorting inside it', () => {
		// The provider restarts `period` at 1 for each overtime, so the raw number
		// must not be used as the chronological period.
		assert.equal(bnxtActionPeriod({ period: 1, periodType: 'REGULAR' }), 1);
		assert.equal(bnxtActionPeriod({ period: 4, periodType: 'REGULAR' }), 4);
		assert.equal(bnxtActionPeriod({ period: 1, periodType: 'OVERTIME' }), 5);
		assert.equal(bnxtActionPeriod({ period: 2, periodType: 'OVERTIME' }), 6);
		assert.equal(bnxtActionPeriod({ period: 5, periodType: 'OVERTIME' }), 5);
		const periodBoundary = (period, periodType, home, away, actionNumber) => ({
			gt: '00:00', clock: '00:00:00', period, periodType, actionNumber,
			actionType: 'game', subType: 'end', tno: 0, s1: home, s2: away,
		});
		const periodStart = (period, periodType, home, away, actionNumber) => ({
			gt: periodType === 'OVERTIME' ? '05:00' : '10:00', period, periodType, actionNumber,
			actionType: 'game', subType: 'start', tno: 0, s1: home, s2: away,
		});
		const result = transformBnxtPbp('N2027_overtime_fixture', {
			seasonYear: '2027', competitionId: 'BNXT2027', source: 'fiba_livestats',
			data: {
				tm: { 1: { name: 'Home', score: 113 }, 2: { name: 'Away', score: 106 } },
				pbp: [
					periodStart(1, 'REGULAR', 0, 0, 1),
					periodBoundary(1, 'REGULAR', 20, 18, 10),
					periodStart(2, 'REGULAR', 20, 18, 11),
					periodBoundary(2, 'REGULAR', 40, 38, 20),
					periodBoundary(3, 'REGULAR', 62, 60, 30),
					periodBoundary(4, 'REGULAR', 84, 84, 40),
					periodStart(1, 'OVERTIME', 84, 84, 50),
					periodBoundary(1, 'OVERTIME', 96, 92, 60),
					periodStart(2, 'OVERTIME', 96, 92, 61),
					periodBoundary(2, 'OVERTIME', 113, 106, 70),
				],
			},
		}, { homeTeamId: 'home-team', awayTeamId: 'away-team' });
		assert.deepEqual(result.events.map((event) => event.period), [1, 1, 2, 2, 3, 4, 5, 5, 6, 6]);
		assert.equal(result.events.at(-1).home_score, 113);
		assert.equal(result.events.at(-1).away_score, 106);
		assert.ok(result.stints.some((stint) => stint.period === 5));
		assert.ok(result.stints.some((stint) => stint.period === 6));
	});

	await t.test('BNXT late clock corrections sort before period-end rows despite later action numbers', () => {
		const result = transformBnxtPbp('N2027_order_fixture', {
			seasonYear: '2027', competitionId: 'BNXT2027', actions: [
				{ id: 1, actionNumber: 1, period: 1, gameTime: '10:00', type: 'GAME_START' },
				{ id: 2, actionNumber: 99, period: 1, gameTime: '00:00', type: 'PERIOD_END' },
				{ id: 3, actionNumber: 100, period: 1, gameTime: '09:30', type: 'SUBSTITUTION', teamId: 'away', playerId: 'B. Away', subType: 'IN' },
			],
		});
		assert.deepEqual(result.events.map((event) => event.seconds_remaining), [600, 570, 0]);
		assert.equal(result.stints.reduce((sum, stint) => sum + stint.duration_seconds, 0), 600);
	});
});

test('Korisliiga PBP Harvester & Transformer Unit Tests', async (t) => {
	await t.test('quarter totals are not emitted as fabricated event-level PBP', async () => {
		const previousFetch = globalThis.fetch;
		const previousNodeEnv = process.env.NODE_ENV;
		const harvester = new KorisliigaPbpHarvester();
		const gameCode = `test-game-${Date.now()}`;
		const cachePath = path.resolve(`data/raw/europe/pbp/korisliiga/2026/F2026_${gameCode}.json`);
		harvester.seasonMap.set('2026', 'season-test-id');
		process.env.NODE_ENV = 'development';
		await fs.mkdir(path.dirname(cachePath), { recursive: true });
		await fs.writeFile(cachePath, JSON.stringify({
			source: 'period_scores',
			actions: [{ id: 1, period: 1, gameTime: '00:05:00', type: '2P', playerId: 'invented-actor' }],
		}), 'utf8');
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url.endsWith(`/games/${gameCode}`)) {
				return new Response(JSON.stringify({
					status: 'CONFIRMED', team_a_name_en: 'Home', team_b_name_en: 'Away',
					team_a_period_1_score: 20, team_b_period_1_score: 18,
					team_a_period_2_score: 21, team_b_period_2_score: 19,
					team_a_period_3_score: 22, team_b_period_3_score: 17,
					team_a_period_4_score: 19, team_b_period_4_score: 20,
					team_a_overtime_1_score: null, team_b_overtime_1_score: null,
					team_a_overtime_2_score: null, team_b_overtime_2_score: null,
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			throw new Error(`Unexpected fetch: ${url}`);
		};
		try {
			const payload = await harvester.fetchKorisliigaPbp(`F2026_${gameCode}`, '2026');
			assert.equal(payload.source, 'period_scores');
			assert.equal(payload.actions, undefined);
			assert.equal(payload.periodScores.length, 4);
			assert.deepEqual(transformKorisliigaPbp('F2026_test-game-id', payload), { events: [], stints: [] });
		} finally {
			globalThis.fetch = previousFetch;
			if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = previousNodeEnv;
			await fs.unlink(cachePath);
		}
	});
	await t.test('an unavailable provider response does not return invented mock actors or clocks', async () => {
		const harvester = new KorisliigaPbpHarvester({ bypassNetwork: true });
		const payload = await harvester.fetchKorisliigaPbp(`F2026_no-feed-${Date.now()}`, '2026');
		assert.equal(payload.source, 'unavailable');
		assert.deepEqual(payload.actions, []);
	});

	await t.test('KorisliigaPbpHarvester parseGameId should parse game codes and season years', () => {
		const harvester = new KorisliigaPbpHarvester();
		assert.deepEqual(harvester.parseGameId('tampereen-pyrinto-vs-kataja-basket-F2024_431de40c-bebb-5f53-813d-66c80842ff20'), {
			competitionId: 'KORISLIIGA2024',
			seasonCode: 'KORISLIIGA2024',
			gameCode: '431de40c-bebb-5f53-813d-66c80842ff20',
			seasonYear: '2024'
		});
		assert.deepEqual(harvester.parseGameId('F2025_abc-123', '2025'), {
			competitionId: 'KORISLIIGA2025',
			seasonCode: 'KORISLIIGA2025',
			gameCode: 'abc-123',
			seasonYear: '2025'
		});
	});

	const declaredFive = (teamId, rows) => ({
		persons: [{
			label: 'Players',
			rows: rows.map(([personId, personName]) => ({ personId, personName, entityId: teamId, starter: true })),
		}],
	});
	const korisliigaStatistics = {
		data: {
			sub: 'statistics',
			banner: { fixture: { id: 'F2024_431de40c' } },
			statistics: { data: { base: {
				home: declaredFive('PYR', [
					['topias-palmi', 'Topias Palmi'],
					['joona-heinonen', 'Joona Heinonen'],
					['rasmus-lindberg', 'Rasmus Lindberg'],
					['teemu-kristeri', 'Teemu Kristeri'],
					['timi-puittinen', 'Timi Puittinen'],
				]),
				away: declaredFive('KAT', [
					['devontae-blanton', 'Devontae Blanton'],
					['mikael-aalto', 'Mikael Aalto'],
					['joel-toikka', 'Joel Toikka'],
					['joel-venhe', 'Joel Venhe'],
					['aleksi-rand', 'Aleksi Rand'],
				]),
			} } },
		},
	};

	await t.test('transformKorisliigaPbp should normalize Korisliiga event stream and generate 5-on-5 stints', () => {
		const rawPayload = {
			seasonYear: '2024',
			competitionId: 'KORISLIIGA2024',
			providerFixtureId: 'F2024_431de40c',
			providerStatistics: korisliigaStatistics,
			actions: [
				{
					id: 1,
					period: 1,
					gameTime: "00:09:50",
					type: "3P",
					isSuccessful: true,
					teamId: "PYR",
					playerId: "topias-palmi",
					homeScore: 3,
					awayScore: 0,
					description: "Topias Palmi onnistunut 3p hypäri"
				},
				{
					id: 2,
					period: 1,
					gameTime: "00:09:30",
					type: "VAIHTO",
					teamId: "KAT",
					playerId: "tuomas-hirvonen",
					subType: "IN",
					homeScore: 3,
					awayScore: 0,
					description: "Vaihto: Tuomas Hirvonen sisään"
				}
			]
		};

		// Without a declared five, event rows must not be converted to stints: a
		// first actor seen in the feed is not a lineup.
		const unseeded = transformKorisliigaPbp('F2024_431de40c', rawPayload);
		assert.equal(unseeded.events.length, 2);
		assert.deepEqual(unseeded.stints, []);

		const starterContext = extractKorisliigaWidgetStarterContext(rawPayload);
		assert.equal(starterContext.home.length, 5);
		assert.equal(starterContext.away.length, 5);

		const { events, stints } = transformKorisliigaPbp('F2024_431de40c', rawPayload, starterContext);
		assert.equal(events.length, 2);
		assert.equal(events[0].event_type, '3FGM');
		assert.equal(events[0].competition_id, 'KORISLIIGA2024');
		assert.equal(events[0].is_scoring_play, 1);
		assert.equal(events[0].game_seconds_remaining, 2390);

		// A period runs 10:00 → 0:00, so the fixture's two events give the
		// declared five the whole period: 10:00 → 09:30 and 09:30 → 0:00.
		assert.equal(stints.length, 2);
		assert.equal(stints[0].period, 1);
		assert.equal(stints[0].start_clock, '10:00');
		assert.equal(stints[0].duration_seconds, 30);
		assert.equal(stints[1].duration_seconds, 570);
		assert.equal(stints[1].end_clock, '00:00');
		assert.deepEqual(JSON.parse(stints[0].home_lineup_hash), [
			'joona-heinonen', 'rasmus-lindberg', 'teemu-kristeri', 'timi-puittinen', 'topias-palmi',
		]);
	});

	await t.test('a same-clock in-before-out pair keeps the Korisliiga five on court', () => {
		// The 2026 fixture tab lists the entering player before the departing one.
		// If the incoming row is dropped because the five is full, the out then
		// leaves four players and no later stint can form.
		const rawPayload = {
			seasonYear: '2026',
			competitionId: 'KORISLIIGA2026',
			providerFixtureId: 'F2026_431de40c',
			providerStatistics: {
				...korisliigaStatistics,
				data: {
					...korisliigaStatistics.data,
					banner: { fixture: { id: 'F2026_431de40c' } },
				},
			},
			actions: [
				{
					id: 1,
					period: 1,
					gameTime: '00:09:50',
					type: '3P',
					isSuccessful: true,
					teamId: 'PYR',
					playerId: 'topias-palmi',
					homeScore: 3,
					awayScore: 0,
					description: 'Topias Palmi onnistunut 3p hypäri'
				},
				{
					id: 2,
					period: 1,
					gameTime: '00:09:00',
					type: 'VAIHTO',
					teamId: 'PYR',
					playerId: 'vaihtopelaaja-kaksi',
					subType: 'IN',
					homeScore: 3,
					awayScore: 0,
					description: 'Vaihto: Vaihtopelaaja Kaksi sisään'
				},
				{
					id: 3,
					period: 1,
					gameTime: '00:09:00',
					type: 'VAIHTO',
					teamId: 'PYR',
					playerId: 'topias-palmi',
					subType: 'OUT',
					homeScore: 3,
					awayScore: 0,
					description: 'Vaihto: Topias Palmi pois'
				}
			]
		};
		const starterContext = extractKorisliigaWidgetStarterContext(rawPayload);
		const { stints } = transformKorisliigaPbp('F2026_431de40c', rawPayload, starterContext);
		assert.equal(stints.length, 2);
		for (const stint of stints) {
			assert.equal(JSON.parse(stint.home_lineup_hash).length, 5);
			assert.equal(JSON.parse(stint.away_lineup_hash).length, 5);
		}
		assert.ok(JSON.parse(stints[1].home_lineup_hash).includes('vaihtopelaaja-kaksi'));
	});

	await t.test('period score summaries are retained as raw data but not misrepresented as play-by-play', () => {
		const result = transformKorisliigaPbp('F2026_game', {
			seasonYear: '2026', competitionId: 'KORISLIIGA2026', source: 'period_scores',
			actions: [{ id: 1, period: 1, gameTime: '00:00', type: 'PERIOD_END', s1: 20, s2: 18 }],
		});
		assert.deepEqual(result, { events: [], stints: [] });
	});
});

test('Adriatic ABA PBP Harvester & Transformer Unit Tests', async (t) => {
	await t.test('AbaPbpHarvester parseGameId should parse game codes and season years', () => {
		const harvester = new AbaPbpHarvester();
		assert.deepEqual(harvester.parseGameId('partizan-vs-crvena-zvezda-V2024_123'), {
			competitionId: 'ABA2024',
			seasonCode: 'ABA2024',
			gameCode: '123',
			seasonYear: '2024'
		});
		assert.deepEqual(harvester.parseGameId('V2026_124', '2026'), {
			competitionId: 'ABA2026',
			seasonCode: 'ABA2026',
			gameCode: '124',
			seasonYear: '2026'
		});
	});

	await t.test('transformAbaPbp should normalize Serbo-Croatian/English ABA event stream and generate 5-on-5 stints', () => {
		const rawPayload = {
			seasonYear: '2024',
			competitionId: 'ABA2024',
			actions: [
				{
					actionNumber: 1,
					period: 1,
					time: "09:45",
					gt: "09:45",
					actionType: "2FGM",
					text: "Filip Rebraca dvojka pogođena",
					team: "CRVE",
					tno: "CRVE",
					personId: "filip-rebraca",
					s1: 2,
					s2: 0,
					scoring: 1
				},
				{
					actionNumber: 2,
					period: 1,
					time: "09:30",
					gt: "09:30",
					actionType: "SUB",
					text: "Antonio Sikiric izmena ulazi",
					team: "PART",
					tno: "PART",
					personId: "antonio-sikiric",
					s1: 2,
					s2: 0,
					scoring: 0
				}
			]
		};

		const { events, stints } = transformAbaPbp('V2024_123', rawPayload);
		assert.equal(events.length, 2);
		assert.equal(events[0].event_type, '2FGM');
		assert.equal(events[0].competition_id, 'ABA2024');
		assert.equal(events[0].is_scoring_play, 1);
		assert.equal(events[0].game_seconds_remaining, 2385);

		assert.equal(stints.length, 1);
		assert.equal(stints[0].period, 1);
		assert.equal(stints[0].duration_seconds, 15);
	});
});

test('German BBL PBP Harvester & Transformer Unit Tests', async (t) => {
	await t.test('BblPbpHarvester parseGameId should parse game codes and season years', () => {
		const harvester = new BblPbpHarvester();
		assert.deepEqual(harvester.parseGameId('fc-bayern-vs-alba-berlin-D2024_48210'), {
			competitionId: 'BBL2024',
			seasonCode: 'BBL2024',
			gameCode: '48210',
			seasonYear: '2024'
		});
		assert.deepEqual(harvester.parseGameId('D2026_48211', '2026'), {
			competitionId: 'BBL2026',
			seasonCode: 'BBL2026',
			gameCode: '48211',
			seasonYear: '2026'
		});
	});

	await t.test('transformBblPbp should normalize German BBL event stream and generate 5-on-5 stints', () => {
		const rawPayload = {
			seasonYear: '2024',
			competitionId: 'BBL2024',
			actions: [
				{
					id: 101,
					period: 1,
					gameTime: "00:09:45",
					type: "TWO_POINT_THROW",
					isSuccessful: true,
					seasonTeamId: "BAY",
					seasonPlayerId: "nick-weiler-babb",
					homeTeamPoints: 2,
					guestTeamPoints: 0,
					coordinates: { x: 12.5, y: 15.0 },
					qualifiers: ["JUMP_SHOT"]
				},
				{
					id: 102,
					period: 1,
					gameTime: "00:09:30",
					type: "SUBSTITUTION",
					isSuccessful: false,
					seasonTeamId: "ALB",
					seasonPlayerId: "louis-olinde",
					assistingSeasonPlayerId: "malte-delow",
					homeTeamPoints: 2,
					guestTeamPoints: 0,
					qualifiers: []
				}
			]
		};

		const { events, stints } = transformBblPbp('D2024_48210', rawPayload);
		assert.equal(events.length, 2);
		assert.equal(events[0].event_type, '2FGM');
		assert.equal(events[0].competition_id, 'BBL2024');
		assert.equal(events[0].loc_x, 12.5);
		assert.equal(events[0].loc_y, 15.0);
		assert.equal(events[0].is_scoring_play, 1);
		assert.equal(events[0].game_seconds_remaining, 2385);

		assert.equal(stints.length, 1);
		assert.equal(stints[0].period, 1);
		assert.equal(stints[0].duration_seconds, 15);
	});
});

test('Greek GBL PBP Harvester & Transformer Unit Tests', async (t) => {
	await t.test('GblPbpHarvester parseGameId should parse game codes and season years', () => {
		const harvester = new GblPbpHarvester();
		assert.deepEqual(harvester.parseGameId('olympiacos-vs-panathinaikos-G2024_65708E5D'), {
			competitionId: 'GBL2024',
			seasonCode: 'GBL2024',
			gameCode: '65708E5D',
			seasonYear: '2024'
		});
		assert.deepEqual(harvester.parseGameId('G2026_65708E5D', '2026'), {
			competitionId: 'GBL2026',
			seasonCode: 'GBL2026',
			gameCode: '65708E5D',
			seasonYear: '2026'
		});
	});

	await t.test('transformGblPbp should normalize Greek GBL event stream and generate 5-on-5 stints', () => {
		const rawPayload = {
			seasonYear: '2024',
			competitionId: 'GBL2024',
			events: [
				{
					raw_index: 0,
					clock: "09:45",
					period: 1,
					score_line: "2 - 0",
					description: "(25) Alec PETERS performed a 2 points lay-up",
					team_code: "OLY",
					player_name: "Alec PETERS"
				},
				{
					raw_index: 1,
					clock: "09:30",
					period: 1,
					score_line: "2 - 0",
					description: "(6) Cendi OSMAN entered the court",
					team_code: "PAN",
					player_name: "Cendi OSMAN"
				}
			]
		};

		const { events, stints } = transformGblPbp('G2024_65708E5D', rawPayload);
		assert.equal(events.length, 2);
		assert.equal(events[0].event_type, '2FGM');
		assert.equal(events[0].competition_id, 'GBL2024');
		assert.equal(events[0].is_scoring_play, 1);
		assert.equal(events[0].game_seconds_remaining, 2385);

		assert.equal(stints.length, 1);
		assert.equal(stints[0].period, 1);
		assert.equal(stints[0].duration_seconds, 15);
	});
});

test('Italian LBA PBP Harvester & Transformer Unit Tests', async (t) => {
	await t.test('LbaPbpHarvester parseGameId should parse game codes and season years', () => {
		const harvester = new LbaPbpHarvester();
		assert.deepEqual(harvester.parseGameId('unahotels-reggio-emilia-vs-dolomiti-energia-trentino-I2024_24662'), {
			competitionId: 'LBA2024',
			seasonCode: 'LBA2024',
			gameCode: '24662',
			seasonYear: '2024'
		});
		assert.deepEqual(harvester.parseGameId('I2025_24663', '2025'), {
			competitionId: 'LBA2025',
			seasonCode: 'LBA2025',
			gameCode: '24663',
			seasonYear: '2025'
		});
	});

	await t.test('transformLbaPbp should normalize Italian LBA event stream and generate 5-on-5 stints', () => {
		const rawPayload = {
			seasonYear: '2024',
			competitionId: 'LBA2024',
			pbp: {
				ht_id: 1652,
				vt_id: 1655,
				actions: [
					{
						action_id: 1,
						description: "Canestro da 2 punti",
						player_id: 7011,
						team_id: 1652,
						minute: 9,
						seconds: 45,
						period: 1,
						print_time: "09:45",
						score: "2 - 0",
						x: 12.5,
						y: 15.0
					},
					{
						action_id: 2,
						description: "Ingresso",
						player_id: 7049,
						team_id: 1655,
						minute: 9,
						seconds: 30,
						period: 1,
						print_time: "09:30",
						score: "2 - 0"
					}
				]
			}
		};

		const { events, stints } = transformLbaPbp('I2024_24662', rawPayload);
		assert.equal(events.length, 2);
		assert.equal(events[0].event_type, '2FGM');
		assert.equal(events[0].competition_id, 'LBA2024');
		assert.equal(events[0].loc_x, 12.5);
		assert.equal(events[0].loc_y, 15.0);
		assert.equal(events[0].is_scoring_play, 1);
		assert.equal(events[0].game_seconds_remaining, 2385);

		assert.equal(stints.length, 1);
		assert.equal(stints[0].period, 1);
		assert.equal(stints[0].duration_seconds, 15);
	});
});

test('French LNB PBP Harvester & Transformer Unit Tests', async (t) => {
	await t.test('LnbPbpHarvester parseGameId should parse game codes and season years', () => {
		const harvester = new LnbPbpHarvester();
		assert.deepEqual(harvester.parseGameId('L2025_1001'), {
			competitionId: 'LNB2025',
			seasonCode: 'LNB2025',
			gameCode: '1001',
			fibaMatchId: '1001',
			seasonYear: '2025'
		});
		assert.deepEqual(harvester.parseGameId('1001', '2024'), {
			competitionId: 'LNB2024',
			seasonCode: 'LNB2024',
			gameCode: '1001',
			fibaMatchId: '1001',
			seasonYear: '2024'
		});
	});

	await t.test('transformLnbPbp should normalize French LNB event stream and generate 5-on-5 stints', () => {
		const rawPayload = {
			seasonYear: '2025',
			competitionId: 'LNB2025',
			actions: [
				{
					id: 1,
					periode: 1,
					chrono: "09:45",
					type: "2FGM",
					sousType: "Dunk",
					libelle: "Tir à 2pts réussi par Mike James",
					equipeId: "MON",
					joueurId: "mike-james",
					scoreDomicile: 2,
					scoreExterieur: 0,
					coordX: 12.5,
					coordY: 15.0,
					distance: 2.5
				},
				{
					id: 2,
					periode: 1,
					chrono: "09:30",
					type: "SUB",
					sousType: "IN",
					libelle: "Changement : Élie Okobo entre sur le terrain",
					equipeId: "ASV",
					joueurId: "elie-okobo",
					scoreDomicile: 2,
					scoreExterieur: 0
				}
			]
		};

		const { events, stints } = transformLnbPbp('L2025_1001', rawPayload);
		assert.equal(events.length, 2);
		assert.equal(events[0].event_type, '2FGM');
		assert.equal(events[0].competition_id, 'LNB2025');
		assert.equal(events[0].loc_x, 12.5);
		assert.equal(events[0].loc_y, 15.0);
		assert.equal(events[0].shot_distance, 2.5);
		assert.equal(events[0].is_scoring_play, 1);
		assert.equal(events[0].game_seconds_remaining, 2385);

		assert.equal(stints.length, 1);
		assert.equal(stints[0].period, 1);
		assert.equal(stints[0].duration_seconds, 15);
	});
});

test('Spanish ACB PBP Harvester & Transformer Unit Tests', async (t) => {
	await t.test('AcbPbpHarvester parseGameId should parse game codes and season years', () => {
		const harvester = new AcbPbpHarvester();
		assert.deepEqual(harvester.parseGameId('A2025_105373'), {
			competitionId: 'ACB2025',
			seasonCode: 'ACB2025',
			gameCode: '105373',
			seasonYear: '2025'
		});
		assert.deepEqual(harvester.parseGameId('105373', '2024'), {
			competitionId: 'ACB2024',
			seasonCode: 'ACB2024',
			gameCode: '105373',
			seasonYear: '2024'
		});
	});

	await t.test('transformAcbPbp should normalize Spanish ACB event stream and generate 5-on-5 stints', () => {
		const rawPayload = {
			seasonYear: '2025',
			competitionId: 'ACB2025',
			jugadas: [
				{
					id: 101,
					periodo: 1,
					tiempo: "09:45",
					tipo: "2FGM",
					subtipo: "Mate",
					texto: "Canasta de 2 puntos de Kevin Punter",
					idEquipo: "BAR",
					idJugador: "30003361",
					puntosLocal: 2,
					puntosVisitante: 0,
					posX: 12.5,
					posY: 15.0,
					distancia: 2.5
				},
				{
					id: 102,
					periodo: 1,
					tiempo: "09:30",
					tipo: "SUB",
					subtipo: "IN",
					texto: "Cambio: Entra Jean Montero",
					idEquipo: "VBC",
					idJugador: "30002844",
					puntosLocal: 2,
					puntosVisitante: 0
				}
			]
		};

		const { events, stints } = transformAcbPbp('A2025_105373', rawPayload);
		assert.equal(events.length, 2);
		assert.equal(events[0].event_type, '2FGM');
		assert.equal(events[0].competition_id, 'ACB2025');
		assert.equal(events[0].loc_x, 12.5);
		assert.equal(events[0].loc_y, 15.0);
		assert.equal(events[0].shot_distance, 2.5);
		assert.equal(events[0].is_scoring_play, 1);
		assert.equal(events[0].game_seconds_remaining, 2385);

		assert.equal(stints.length, 1);
		assert.equal(stints[0].period, 1);
		assert.equal(stints[0].duration_seconds, 15);
	});
});

test('EuroLeague PBP Harvester & Transformer Unit Tests', async (t) => {
	await t.test('EuroleaguePbpHarvester parseGameId should parse game codes and normalize 2-digit years to 4-digit API season codes', () => {
		const harvester = new EuroleaguePbpHarvester();
		assert.deepEqual(harvester.parseGameId('realmadrid-vs-panathinaikos-E2024_1'), {
			competition: 'euroleague',
			seasonCode: 'E2024',
			gameCode: '1'
		});
		assert.deepEqual(harvester.parseGameId('matchup-U2024_15'), {
			competition: 'eurocup',
			seasonCode: 'U2024',
			gameCode: '15'
		});
		assert.deepEqual(harvester.parseGameId('matchup-E25_1'), {
			competition: 'euroleague',
			seasonCode: 'E2025',
			gameCode: '1'
		});
		assert.deepEqual(harvester.parseGameId('matchup-U25_10'), {
			competition: 'eurocup',
			seasonCode: 'U2025',
			gameCode: '10'
		});
	});

	await t.test('transformEuroleaguePbp should normalize event streams and derive 5-on-5 stints from Rows array', () => {
		const rawPayload = {
			seasonCode: 'E2024',
			pbp: {
				TeamA: 'RMD',
				CodeTeamA: 'RMD',
				TeamB: 'PAN',
				CodeTeamB: 'PAN',
				Rows: [
					{
						NUMBEROFPLAY: 1,
						PERIOD: 1,
						MINUTE: 1,
						MARKERTIME: '09:45',
						PLAYTYPE: '2FGM',
						TYPE: 'Layup',
						TEAM: 'RMD',
						PLAYER_ID: 'P001',
						PASSING_PLAYER_ID: 'P002',
						POINTS_A: 2,
						POINTS_B: 0,
						PLAYINFO: 'Layup made'
					},
					{
						NUMBEROFPLAY: 2,
						PERIOD: 1,
						MINUTE: 2,
						MARKERTIME: '09:30',
						PLAYTYPE: 'SUB',
						TYPE: 'IN',
						TEAM: 'PAN',
						PLAYER_ID: 'P003',
						POINTS_A: 2,
						POINTS_B: 0,
						PLAYINFO: 'Sub in'
					}
				]
			},
			points: {
				Rows: [
					{ NUM_ANOT: 1, COORD_X: 15.0, COORD_Y: 20.0, DISTANCE: 3.5 }
				]
			},
			box: {
				Stats: [
					{ Team: 'REAL MADRID', PlayersStats: ['P001', 'P002', 'P004', 'P005', 'P006'].map((id) => ({ Player_ID: id, IsStarter: 1, Team: 'RMD' })) },
					{ Team: 'PANATHINAIKOS', PlayersStats: ['P003', 'P007', 'P008', 'P009', 'P010'].map((id) => ({ Player_ID: id, IsStarter: 1, Team: 'PAN' })) }
				]
			}
		};

		const { events, stints } = transformEuroleaguePbp('E2024_1', rawPayload);
		assert.equal(events.length, 2);
		assert.equal(events[0].event_type, '2FGM');
		assert.equal(events[0].loc_x, 15.0);
		assert.equal(events[0].loc_y, 20.0);
		assert.equal(events[0].shot_distance, 3.5);
		assert.equal(events[0].is_scoring_play, 1);
		assert.equal(events[0].game_seconds_remaining, 2385);

		assert.equal(stints.length, 1);
		assert.equal(stints[0].period, 1);
		assert.equal(stints[0].duration_seconds, 15);
	});

	await t.test('transformEuroleaguePbp should support Quarter-based object payloads (FirstQuarter, SecondQuarter, etc.)', () => {
		const quarterPayload = {
			seasonCode: 'E2021',
			pbp: {
				TeamA: 'MCO',
				CodeTeamA: 'MCO',
				TeamB: 'PAN',
				CodeTeamB: 'PAN',
				FirstQuarter: [
					{
						NUMBEROFPLAY: 1,
						MARKERTIME: '09:50',
						MINUTE: 1,
						PLAYTYPE: '2FGM',
						CODETEAM: 'MCO',
						PLAYER_ID: 'P100',
						POINTS_A: 2,
						POINTS_B: 0,
						PLAYINFO: 'Jump Shot Made'
					}
				],
				SecondQuarter: [
					{
						NUMBEROFPLAY: 2,
						MARKERTIME: '08:15',
						MINUTE: 2,
						PLAYTYPE: '3FGM',
						CODETEAM: 'PAN',
						PLAYER_ID: 'P200',
						POINTS_A: 2,
						POINTS_B: 3,
						PLAYINFO: '3PT Shot Made'
					}
				]
			},
			box: {
				Stats: [
					{ Team: 'MONACO', PlayersStats: ['P100', 'P101', 'P102', 'P103', 'P104'].map((id) => ({ Player_ID: id, IsStarter: 1, Team: 'MCO' })) },
					{ Team: 'PANATHINAIKOS', PlayersStats: ['P200', 'P201', 'P202', 'P203', 'P204'].map((id) => ({ Player_ID: id, IsStarter: 1, Team: 'PAN' })) }
				]
			}
		};

		const { events, stints } = transformEuroleaguePbp('E2021_1', quarterPayload);
		assert.equal(events.length, 2);
		assert.equal(events[0].period, 1);
		assert.equal(events[0].team_id, 'MCO');
		assert.equal(events[0].player_id, 'P100');
		assert.equal(events[1].period, 2);
		assert.equal(events[1].team_id, 'PAN');
		assert.equal(events[1].player_id, 'P200');

		// Same-clock scores are retained for point reconciliation, but the
		// zero-duration row is not valid lineup exposure.
		assert.equal(stints.length, 2);
		assert.ok(stints.every((stint) => stint.duration_seconds === 0));
	});

	await t.test('transformEuroleaguePbp withholds lineup stints when no declared starting five exists', () => {
		// The feed carries no period-start lineup events, so a payload without the
		// box score cannot state who began the game. Guessing from event order puts a
		// bench player on the floor and leaves a real starter unaccounted for, which
		// is a wrong lineup rather than a missing one.
		const rawPayload = {
			seasonCode: 'E2024',
			pbp: {
				TeamA: 'RMD',
				CodeTeamA: 'RMD',
				TeamB: 'PAN',
				CodeTeamB: 'PAN',
				Rows: [
					{ NUMBEROFPLAY: 1, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:45', PLAYTYPE: '2FGM', TEAM: 'RMD', PLAYER_ID: 'P001', POINTS_A: 2, POINTS_B: 0 },
					{ NUMBEROFPLAY: 2, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:30', PLAYTYPE: 'SUB', TYPE: 'IN', TEAM: 'RMD', PLAYER_ID: 'P011', POINTS_A: 2, POINTS_B: 0 }
				]
			}
		};

		const { events, stints } = transformEuroleaguePbp('E2024_2', rawPayload);
		assert.equal(events.length, 2);
		assert.deepEqual(stints, []);
	});

	await t.test('transformEuroleaguePbp seeds the declared five instead of the first-seen actors', () => {
		// The first event belongs to a bench player, and a starter is replaced
		// before he acts. Only the declared five can produce the correct lineup.
		const rawPayload = {
			seasonCode: 'E2024',
			pbp: {
				TeamA: 'RMD',
				CodeTeamA: 'RMD',
				TeamB: 'PAN',
				CodeTeamB: 'PAN',
				Rows: [
					{ NUMBEROFPLAY: 1, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:45', PLAYTYPE: '2FGM', TEAM: 'RMD', PLAYER_ID: 'P011', POINTS_A: 2, POINTS_B: 0 },
					{ NUMBEROFPLAY: 2, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:00', PLAYTYPE: 'SUB', TYPE: 'OUT', TEAM: 'RMD', PLAYER_ID: 'P001', POINTS_A: 2, POINTS_B: 0 },
					{ NUMBEROFPLAY: 3, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:00', PLAYTYPE: 'SUB', TYPE: 'IN', TEAM: 'RMD', PLAYER_ID: 'P012', POINTS_A: 2, POINTS_B: 0 },
					{ NUMBEROFPLAY: 4, PERIOD: 1, MINUTE: 1, MARKERTIME: '08:30', PLAYTYPE: '2FGM', TEAM: 'RMD', PLAYER_ID: 'P012', POINTS_A: 4, POINTS_B: 0 }
				]
			},
			box: {
				Stats: [
					{ Team: 'REAL MADRID', PlayersStats: ['P001', 'P002', 'P004', 'P005', 'P006'].map((id) => ({ Player_ID: id, IsStarter: 1, Team: 'RMD' })) },
					{ Team: 'PANATHINAIKOS', PlayersStats: ['P003', 'P007', 'P008', 'P009', 'P010'].map((id) => ({ Player_ID: id, IsStarter: 1, Team: 'PAN' })) }
				]
			}
		};

		const { stints } = transformEuroleaguePbp('E2024_3', rawPayload);
		assert.ok(stints.length >= 2);
		const first = JSON.parse(stints[0].home_lineup_hash);
		assert.equal(first.length, 5);
		assert.ok(first.includes('P001'));
		assert.ok(!first.includes('P011'));
		const last = JSON.parse(stints.at(-1).home_lineup_hash);
		assert.ok(last.includes('P012'));
		assert.ok(!last.includes('P001'));
		assert.equal(last.length, 5);
	});

	await t.test('transformEuroleaguePbp reads the opening five from the first substitution direction without a box score', () => {
		// Older EuroLeague captures state the substitution direction inline
		// (`PLAYTYPE` = `OUT`/`IN`) and carry no box score. A player whose first
		// substitution is an `Out` began the game, because a bench player can only
		// enter first, so the direction states the opening five with no guess.
		const rows = [];
		let play = 1;
		for (const id of ['P001', 'P002', 'P003', 'P004', 'P005']) {
			rows.push({ NUMBEROFPLAY: play++, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:30', PLAYTYPE: 'OUT', TEAM: 'RMD', PLAYER_ID: id, POINTS_A: 0, POINTS_B: 0 });
		}
		for (const id of ['P101', 'P102', 'P103', 'P104', 'P105']) {
			rows.push({ NUMBEROFPLAY: play++, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:30', PLAYTYPE: 'OUT', TEAM: 'PAN', PLAYER_ID: id, POINTS_A: 0, POINTS_B: 0 });
		}
		rows.push({ NUMBEROFPLAY: play++, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:00', PLAYTYPE: 'SUB', TYPE: 'OUT', TEAM: 'RMD', PLAYER_ID: 'P001', POINTS_A: 0, POINTS_B: 0 });
		rows.push({ NUMBEROFPLAY: play++, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:00', PLAYTYPE: 'SUB', TYPE: 'IN', TEAM: 'RMD', PLAYER_ID: 'P006', POINTS_A: 0, POINTS_B: 0 });
		for (const [outId, inId] of [['P002', 'P007'], ['P003', 'P008'], ['P004', 'P009'], ['P005', 'P010']]) {
			rows.push({ NUMBEROFPLAY: play++, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:00', PLAYTYPE: 'SUB', TYPE: 'OUT', TEAM: 'RMD', PLAYER_ID: outId, POINTS_A: 0, POINTS_B: 0 });
			rows.push({ NUMBEROFPLAY: play++, PERIOD: 1, MINUTE: 1, MARKERTIME: '09:00', PLAYTYPE: 'SUB', TYPE: 'IN', TEAM: 'RMD', PLAYER_ID: inId, POINTS_A: 0, POINTS_B: 0 });
		}
		for (const [outId, inId] of [['P101', 'P106'], ['P102', 'P107'], ['P103', 'P108'], ['P104', 'P109'], ['P105', 'P110']]) {
			rows.push({ NUMBEROFPLAY: play++, PERIOD: 1, MINUTE: 1, MARKERTIME: '08:40', PLAYTYPE: 'SUB', TYPE: 'OUT', TEAM: 'PAN', PLAYER_ID: outId, POINTS_A: 0, POINTS_B: 0 });
			rows.push({ NUMBEROFPLAY: play++, PERIOD: 1, MINUTE: 1, MARKERTIME: '08:40', PLAYTYPE: 'SUB', TYPE: 'IN', TEAM: 'PAN', PLAYER_ID: inId, POINTS_A: 0, POINTS_B: 0 });
		}
		rows.push({ NUMBEROFPLAY: play++, PERIOD: 1, MINUTE: 1, MARKERTIME: '08:20', PLAYTYPE: '2FGM', TEAM: 'RMD', PLAYER_ID: 'P006', POINTS_A: 2, POINTS_B: 0 });

		const rawPayload = {
			seasonCode: 'E2025',
			pbp: {
				TeamA: 'RMD',
				CodeTeamA: 'RMD',
				TeamB: 'PAN',
				CodeTeamB: 'PAN',
				Rows: rows
			}
		};

		const { events } = transformEuroleaguePbp('E2025_1', rawPayload);
		const starters = readEuroleagueSubDirectionStarters(events, 'RMD', 'PAN');
		assert.ok(starters);
		assert.deepEqual(starters.home.slice().sort(), ['P001', 'P002', 'P003', 'P004', 'P005']);
		assert.deepEqual(starters.away.slice().sort(), ['P101', 'P102', 'P103', 'P104', 'P105']);
		const benchFirst = readEuroleagueSubDirectionStarters(
			[{ event_type: 'IN', team_id: 'RMD', player_id: 'P001' }],
			'RMD',
			'PAN',
		);
		assert.equal(benchFirst, null);
	});
});

test('Europe, ACB, LNB, LBA, GBL, BBL, ABA, BNXT & Korisliiga PBP Full Pipeline Integration Test', async (t) => {
	// Setup clean mock scraper
	const scraper = new EuropeScraper({ competitions: 'acb,lnb,lba,gbl,bbl,aba,bnxt,korisliiga,euroleague', boxscoreType: 'pbp' });
	scraper.pbpHarvester.bypassNetwork = true;
	scraper.acbPbpHarvester.bypassNetwork = true;
	scraper.lnbPbpHarvester.bypassNetwork = true;
	scraper.lbaPbpHarvester.bypassNetwork = true;
	scraper.gblPbpHarvester.bypassNetwork = true;
	scraper.bblPbpHarvester.bypassNetwork = true;
	scraper.abaPbpHarvester.bypassNetwork = true;
	scraper.bnxtPbpHarvester.bypassNetwork = true;
	scraper.korisliigaPbpHarvester.bypassNetwork = true;
	scraper.getSeasonGameSlugs = async function() {
		this.gameSlugs = [
			'realmadrid-vs-panathinaikos-E2024_1',
			'barcelona-vs-valencia-A2024_105373',
			'asvel-vs-monaco-L2024_1001',
			'unahotels-reggio-emilia-vs-dolomiti-energia-trentino-I2024_24662',
			'olympiacos-vs-panathinaikos-G2024_65708E5D',
			'fc-bayern-vs-alba-berlin-D2024_48210',
			'partizan-vs-crvena-zvezda-V2024_123',
			'filou-oostende-vs-spirou-basket-N2024_7161',
			'tampereen-pyrinto-vs-kataja-basket-F2024_431de40c'
		];
		return this;
	};

	await t.test('Full Europe, ACB, LNB, LBA, GBL, BBL, ABA, BNXT & Korisliiga PBP Pipeline Execution: Extract -> Transform -> Load -> SQLite Audit', async () => {
		// Korisliiga's harvester deliberately returns an unavailable payload instead of
		// inventing player events, and no provider capture is retained for this fixture.
		// Seed the raw file with the same declared payload the transformer test uses so
		// the pipeline runs from a clean checkout instead of depending on an untracked
		// local capture that happened to exist beside the test directory.
		const korisliigaRawPath = path.resolve(`data/raw/${league}/pbp/korisliiga/${year}/F2024_431de40c.json`);
		await fs.mkdir(path.dirname(korisliigaRawPath), { recursive: true });
		const seededFive = (teamId, rows) => ({
			persons: [{
				label: 'Players',
				rows: rows.map(([personId, personName]) => ({ personId, personName, entityId: teamId, starter: true })),
			}],
		});
		await fs.writeFile(korisliigaRawPath, JSON.stringify({
			seasonYear: year,
			competitionId: 'KORISLIIGA2024',
			providerFixtureId: 'F2024_431de40c',
			providerStatistics: {
				data: {
					sub: 'statistics',
					banner: { fixture: { id: 'F2024_431de40c' } },
					statistics: { data: { base: {
						home: seededFive('PYR', [
							['topias-palmi', 'Topias Palmi'],
							['joona-heinonen', 'Joona Heinonen'],
							['rasmus-lindberg', 'Rasmus Lindberg'],
							['teemu-kristeri', 'Teemu Kristeri'],
							['timi-puittinen', 'Timi Puittinen'],
						]),
						away: seededFive('KAT', [
							['devontae-blanton', 'Devontae Blanton'],
							['mikael-aalto', 'Mikael Aalto'],
							['joel-toikka', 'Joel Toikka'],
							['joel-venhe', 'Joel Venhe'],
							['aleksi-rand', 'Aleksi Rand'],
						]),
					} } },
				},
			},
			actions: [
				{ id: 1, period: 1, gameTime: '00:09:50', type: '3P', isSuccessful: true, teamId: 'PYR', playerId: 'topias-palmi', homeScore: 3, awayScore: 0, description: 'Topias Palmi 3p' },
				{ id: 2, period: 1, gameTime: '00:09:30', type: 'VAIHTO', teamId: 'KAT', playerId: 'tuomas-hirvonen', subType: 'IN', homeScore: 3, awayScore: 0, description: 'Vaihto: Tuomas Hirvonen sisään' }
			]
		}));

		// Stage 1: Extract
		const extractedGameIds = await extractStage(scraper, league, year, { type: 'pbp', competitions: 'acb,lnb,lba,gbl,bbl,aba,bnxt,korisliiga,euroleague' });
		assert.equal(extractedGameIds.length, 9);
		assert.ok(extractedGameIds.includes('E2024_1'));
		assert.ok(extractedGameIds.includes('A2024_105373'));
		assert.ok(extractedGameIds.includes('L2024_1001'));
		assert.ok(extractedGameIds.includes('I2024_24662'));
		assert.ok(extractedGameIds.includes('G2024_65708E5D'));
		assert.ok(extractedGameIds.includes('D2024_48210'));
		assert.ok(extractedGameIds.includes('V2024_123'));
		assert.ok(extractedGameIds.includes('N2024_7161'));
		assert.ok(extractedGameIds.includes('F2024_431de40c'));

		// Verify competition filtering: transform with --competition=aba should only transform ABA events
		const abaOnlyData = await transformStage(league, year, { type: 'pbp', competition: 'aba' });
		assert.equal(abaOnlyData.events.length, 2);
		assert.ok(abaOnlyData.events.every(e => e.game_id === 'V2024_123'));

		// Verify BNXT competition filtering
		const bnxtOnlyData = await transformStage(league, year, { type: 'pbp', competition: 'bnxt' });
		assert.equal(bnxtOnlyData.events.length, 2);
		assert.ok(bnxtOnlyData.events.every(e => e.game_id === 'N2024_7161'));

		// Verify Korisliiga competition filtering
		const korisliigaOnlyData = await transformStage(league, year, { type: 'pbp', competition: 'korisliiga' });
		assert.equal(korisliigaOnlyData.events.length, 2);
		assert.ok(korisliigaOnlyData.events.every(e => e.game_id === 'F2024_431de40c'));

		// Stage 2: Transform all competitions
		const transformedData = await transformStage(league, year, { type: 'pbp', competitions: 'acb,lnb,lba,gbl,bbl,aba,bnxt,korisliiga,euroleague' });
		assert.ok(transformedData.events.length > 0);
		assert.ok(transformedData.stints.length > 0);

		// Stage 3: Load
		await loadStage(league, year, transformedData, {
			type: 'pbp',
			competitions: 'acb,lnb,lba,gbl,bbl,aba,bnxt,korisliiga,euroleague',
			databaseDirectory: testDatabaseDirectory,
		});

		const snapshotDb = await initDatabase(league, 'euroleague', testDatabaseDirectory);
		try {
			snapshotDb.prepare(`INSERT INTO game_play_by_play (event_id, game_id, competition_id, period, clock, seconds_remaining, event_type, home_score, away_score)
				VALUES ('E2024_1_stale_source_row', 'E2024_1', 'EUROLEAGUE2024', 4, '00:01', 1, 'STALE_PROVIDER_ROW', 999, 999)`).run();
		} finally {
			snapshotDb.close();
		}
		await loadStage(league, year, transformedData, {
			type: 'pbp',
			competitions: 'acb,lnb,lba,gbl,bbl,aba,bnxt,korisliiga,euroleague',
			databaseDirectory: testDatabaseDirectory,
		});

		// Stage 4: Verify each competition's isolated database.
		let db = await initDatabase(league, 'euroleague', testDatabaseDirectory);
		try {
			assert.equal(db.prepare("SELECT COUNT(*) AS count FROM game_play_by_play WHERE event_id = 'E2024_1_stale_source_row'").get().count, 0, 'PBP reload must remove stale provider rows for replaced games');
			const expected = [
				['euroleague', 'E2024_1'], ['acb', 'A2024_105373'], ['french_pro_a', 'L2024_1001'],
				['italian_serie_a_basketball', 'I2024_24662'], ['greek_basketball', 'G2024_65708E5D'], ['german_bbl', 'D2024_48210'],
				['adriatic_basketball', 'V2024_123'], ['bnxt', 'N2024_7161'], ['korisliiga', 'F2024_431de40c'],
			];
			for (const [competition, gameId] of expected) {
				const competitionDb = competition === 'euroleague'
					? db
					: await initDatabase(league, competition, testDatabaseDirectory);
				try {
					assert.equal(competitionDb.prepare('SELECT COUNT(*) AS count FROM game_play_by_play WHERE game_id = ?').get(gameId).count, 2, `${competition} events`);
					// Korisliiga's fixture has a declared five and two events, so the
					// period-boundary close gives it two stints; the other fixtures
					// carry an explicit period-end row.
					const expectedStints = competition === 'korisliiga' ? 2 : 1;
					assert.equal(competitionDb.prepare('SELECT COUNT(*) AS count FROM game_stints WHERE game_id = ?').get(gameId).count, expectedStints, `${competition} stints`);
				} finally {
					if (competitionDb !== db) competitionDb.close();
				}
			}

			// Populate team_game_stats record to test AuditEngine PBP stats query
			db.prepare(`
				INSERT INTO team_game_stats (
					game_id, team_id, team_name, team_abbreviation, team_city, min,
					fgm, fga, fg_pct, fg3m, fg3a, fg3_pct, ftm, fta, ft_pct,
					oreb, dreb, reb, ast, stl, blk, tov, pf, pts, plus_minus,
					ts_pct, efg_pct, season, league, synced
				) VALUES (
					'E2024_1', 'RMD', 'Real Madrid', 'RMD', 'Madrid', '200:00',
					30, 60, 0.5, 10, 25, 0.4, 15, 20, 0.75,
					8, 25, 33, 20, 5, 3, 10, 15, 85, 5,
					0.6, 0.55, '2024', 'europe_pbp_test', 0
				)
			`).run();

			const engine = new AuditEngine(testDbPath);
			const fullAudit = engine.runFullAudit();

			assert.ok(fullAudit.totalPbpEvents > 0);
			assert.ok(fullAudit.totalPbpStints > 0);
		} finally {
			if (db) {
				db.close();
				db = null;
			}
		}
	});
});
