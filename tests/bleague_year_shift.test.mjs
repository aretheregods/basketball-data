import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, it } from 'node:test';

import {
	YEAR_SHIFT_RULE_VERSION,
	findYearShiftedGame,
	loadPriorSeasonRows,
	scheduleRowDate,
} from '../src/scrapers/bleague/bleague_year_shift.mjs';
import { BLeagueHarvester } from '../src/scrapers/bleague/harvesters/BLeagueHarvester.mjs';

describe('scheduleRowDate', () => {
	it('reads an exact calendar date from either spelling', () => {
		assert.equal(scheduleRowDate({ gameDate: '2027-09-25' }), '2027-09-25');
		assert.equal(scheduleRowDate({ scheduledStart: '2027-09-25T06:00:00.000Z' }), '2027-09-25');
	});

	it('refuses to guess a missing or malformed date', () => {
		assert.equal(scheduleRowDate({ gameDate: '' }), null);
		assert.equal(scheduleRowDate({ gameDate: '2027-09' }), null);
		assert.equal(scheduleRowDate(null), null);
	});
});

describe('findYearShiftedGame', () => {
	const priorRows = [
		{ scheduleKey: '506379', gameDate: '2026-09-25', gameState: 'final', homeScore: 82, awayScore: 90 },
	];

	it('refuses a fixture the prior payload placed exactly one year earlier', () => {
		const refusal = findYearShiftedGame(
			{ scheduleKey: '506379', gameDate: '2027-09-25', homeTeamName: 'A', awayTeamName: 'B' },
			priorRows
		);
		assert.deepEqual(refusal, {
			rule: YEAR_SHIFT_RULE_VERSION,
			scheduleKey: '506379',
			date: '2027-09-25',
			priorDate: '2026-09-25',
			dayGap: 365,
			priorState: 'final',
			homeTeamName: 'A',
			awayTeamName: 'B',
		});
	});

	it('leaves a same-key fixture on another day alone', () => {
		// Two meetings of the same clubs legitimately carry different schedule keys; a shared key
		// days or half a season later is a reschedule inside its own season, not a year shift.
		assert.equal(
			findYearShiftedGame({ scheduleKey: '506379', gameDate: '2027-01-12' }, priorRows),
			null
		);
		assert.equal(
			findYearShiftedGame({ scheduleKey: '506379', gameDate: '2026-09-25' }, priorRows),
			null
		);
	});

	it('leaves a key the prior payload never recorded alone', () => {
		assert.equal(
			findYearShiftedGame({ scheduleKey: '506999', gameDate: '2027-09-25' }, priorRows),
			null
		);
		assert.equal(findYearShiftedGame({ scheduleKey: '506379', gameDate: '2027-09-25' }, []), null);
		assert.equal(findYearShiftedGame({ scheduleKey: '', gameDate: '2027-09-25' }, priorRows), null);
	});
});

describe('loadPriorSeasonRows', () => {
	it('reads the sibling payload of the previous season', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bleague-year-shift-'));
		const schedulePath = path.join(directory, 'schedule_2026.json');
		await fs.writeFile(
			path.join(directory, 'schedule_2025.json'),
			JSON.stringify({ season: '2025', data: [{ scheduleKey: '506379', gameDate: '2026-09-25' }] }),
			'utf8'
		);
		const evidence = await loadPriorSeasonRows(schedulePath);
		assert.equal(evidence.season, 2025);
		assert.equal(evidence.source, path.join(directory, 'schedule_2025.json'));
		assert.equal(evidence.rows.length, 1);
	});

	it('reports a missing prior payload as unavailable rather than empty', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bleague-year-shift-'));
		const evidence = await loadPriorSeasonRows(path.join(directory, 'schedule_2026.json'));
		assert.equal(evidence.season, 2025);
		assert.equal(evidence.source, null);
		assert.deepEqual(evidence.rows, []);
		assert.deepEqual(await loadPriorSeasonRows(''), { season: null, source: null, rows: [] });
	});
});

describe('BLeagueHarvester year-shift refusal', () => {
	it('drops a shifted fixture from the capture and reports it', async () => {
		// This suite runs without `NODE_ENV=test` so the harvester takes its real walk; the
		// network is replaced by a stub that serves one fixture on its shifted date only.
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bleague-harvest-shift-'));
		await fs.writeFile(
			path.join(directory, 'schedule_2025.json'),
			JSON.stringify({
				season: '2025',
				data: [{ scheduleKey: '506379', gameDate: '2026-09-25', gameState: 'final' }],
			}),
			'utf8'
		);
		const harvester = new BLeagueHarvester(null);
		harvester.schedulePath = path.join(directory, 'schedule_2026.json');
		harvester.requestDelayMs = 0;
				harvester.request = async (url) => {
			if (!url.includes('year=2027&mon=09&day=25')) return { topics: [] };
			// One fixture the prior payload already places a year earlier, and one genuine new
			// fixture on the same day, so the persisted payload shows only the second.
			return {
				topics: [
					'<li class="list-item" id="506379"><span class="team-name">秋田</span>' +
						'<span class="team-name">信州</span><span class="info-scorestate"><span>FINAL</span></span></li>',
					'<li class="list-item" id="506500"><span class="team-name">琉球</span>' +
						'<span class="team-name">大阪</span><span class="info-scorestate"><span>FINAL</span></span></li>',
				],
			};
		};

		const slugs = await harvester.getSeasonGameSlugs(2026);
		assert.deepEqual(slugs, ['琉球-vs-大阪-BLEAGUE2026_506500']);
		assert.equal(harvester.yearShiftedGames.length, 1);
		assert.equal(harvester.yearShiftedGames[0].scheduleKey, '506379');
		assert.equal(harvester.yearShiftedGames[0].date, '2027-09-25');
		assert.equal(harvester.yearShiftedGames[0].priorDate, '2026-09-25');

		const payload = JSON.parse(await fs.readFile(harvester.schedulePath, 'utf8'));
		assert.deepEqual(
			payload.data.map((row) => [row.scheduleKey, row.gameDate]),
			[['506500', '2027-09-25']]
		);
	});
});

describe('dayDistance', () => {
	it('measures whole calendar days across month and year boundaries', async () => {
		const { dayDistance } = await import('../src/scrapers/bleague/bleague_year_shift.mjs');
		assert.equal(dayDistance('2026-09-27', '2027-09-27'), 365);
		assert.equal(dayDistance('2027-09-28', '2026-09-27'), 366);
		assert.equal(dayDistance('2026-05-02', '2026-05-02'), 0);
	});
});

describe('findYearShiftedGame round drift', () => {
	it('refuses the captured echo whose requested day is three days off the recorded round', () => {
		// Captured cases: key 506394 sits at 2026-09-27 in the 2025 payload while the feed served it
		// for 2027-09-30, and key 508102 sits at 2026-01-04 while the feed served it for 2027-01-07.
		// Every echoed row in the 2026 harvest drifted by the same three days.
		const rows = [{ scheduleKey: '506394', gameDate: '2026-09-27', gameState: 'final' }];
		const refusal = findYearShiftedGame({ scheduleKey: '506394', gameDate: '2027-09-30' }, rows);
		assert.equal(refusal?.priorDate, '2026-09-27');
		assert.equal(refusal?.scheduleKey, '506394');
		assert.equal(refusal?.dayGap, 368);
		assert.equal(
			findYearShiftedGame(
				{ scheduleKey: '508102', gameDate: '2027-01-07' },
				[{ scheduleKey: '508102', gameDate: '2026-01-04', gameState: 'final' }]
			)?.priorDate,
			'2026-01-04'
		);
	});

	it('does not reach a same-key reschedule weeks later in the same season', () => {
		const rows = [{ scheduleKey: '506394', gameDate: '2026-09-25', gameState: 'final' }];
		assert.equal(findYearShiftedGame({ scheduleKey: '506394', gameDate: '2026-10-15' }, rows), null);
	});
});

describe('parseDetailGameDate', () => {
	it('reads the round date the game page publishes', async () => {
		const { parseDetailGameDate } = await import('../src/scrapers/bleague/harvesters/BLeagueHarvester.mjs');
		assert.equal(
			parseDetailGameDate(
				'<title>りそなグループ B.LEAGUE 2026-27 リーグ戦 2026/12/11 A千葉 VS 仙台 | B.LEAGUE</title>'
			),
			'2026-12-11'
		);
	});

	it('refuses to guess a date the page does not carry', async () => {
		const { parseDetailGameDate } = await import('../src/scrapers/bleague/harvesters/BLeagueHarvester.mjs');
		assert.equal(parseDetailGameDate('<title>B.LEAGUE</title>'), null);
		assert.equal(parseDetailGameDate(null), null);
	});
});

describe('BLeagueHarvester duplicated round block', () => {
	it('dates a fixture from its own page when the feed lists it under two days', async () => {
		// The day-scoped feed answers with the same round block for December 8 and 11; the game
		// page dates the fixture December 11, which is the round the box score later agrees with.
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bleague-harvest-duplicate-'));
		const harvester = new BLeagueHarvester({
			fetchGameDetailHtml: async () =>
				'<title>りそなグループ B.LEAGUE 2026-27 リーグ戦 2026/12/11 A千葉 VS 仙台 | B.LEAGUE</title>',
		});
		harvester.schedulePath = path.join(directory, 'schedule_2026.json');
		harvester.requestDelayMs = 0;
		const round = [
			'<li class="list-item" id="506633"><span class="team-name">A千葉</span>' +
				'<span class="team-name">仙台</span></li>',
		];
		harvester.request = async (url) =>
			/year=2026&mon=12&day=(08|11)/.test(url) ? { topics: round } : { topics: [] };

		const slugs = await harvester.getSeasonGameSlugs(2026);
		assert.deepEqual(slugs, ['A千葉-vs-仙台-BLEAGUE2026_506633']);

		const payload = JSON.parse(await fs.readFile(harvester.schedulePath, 'utf8'));
		assert.deepEqual(payload.data.map((row) => [row.scheduleKey, row.gameDate]), [
			['506633', '2026-12-11'],
		]);
		assert.equal(harvester.officialDateCache.size, 1);
	});
});
