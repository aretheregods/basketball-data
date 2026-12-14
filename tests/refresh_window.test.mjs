import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { windowSince } from '../scripts/intraday_leagues.mjs';
import {
	calendarDate,
	filterWindowFiles,
	isOnOrAfter,
	normaliseSince,
	readWindowManifest,
	resolveWindowIds,
	scheduleEntries,
	selectStaleIds,
	writeWindowManifest,
} from '../src/utils/refreshWindow.mjs';

describe('refresh window', () => {
	it('accepts a real calendar date and refuses anything else', () => {
		assert.equal(normaliseSince('2026-12-13'), '2026-12-13');
		assert.equal(normaliseSince(' 2026-12-13 '), '2026-12-13');
		assert.equal(normaliseSince('2026-02-30'), undefined);
		assert.equal(normaliseSince('13/12/2026'), undefined);
		assert.equal(normaliseSince(''), undefined);
		assert.equal(normaliseSince(undefined), undefined);
	});

	it('reads a calendar date from every source shape the schedules use', () => {
		assert.equal(calendarDate('2026-12-13T09:00:00Z'), '2026-12-13');
		assert.equal(calendarDate('2026-12-13 20:00:00'), '2026-12-13');
		assert.equal(calendarDate(1797120000), '2026-12-13');
		assert.equal(calendarDate(null), null);
		assert.equal(calendarDate('not a date'), null);
		assert.equal(isOnOrAfter('2026-12-13', '2026-12-13'), true);
		assert.equal(isOnOrAfter('2026-12-12T23:00:00Z', '2026-12-13'), false);
	});

	it('reads the NBA, Europe and B.League schedule shapes', () => {
		const nba = {
			leagueSchedule: {
				gameDates: [{ games: [{ gameId: '0012600009', gameDateTimeUTC: '2026-10-03T23:00:00Z' }] }],
			},
		};
		const europe = { games: [{ identifier: 'U2026_213', date: '2026-12-13' }] };
		const bleague = { data: [{ scheduleKey: 'B2026_1', gameDate: '2026-12-11' }] };
		const nbl = { data: [{ id: 'N2026_7', start_time_datetime: '2026-12-13T08:00:00Z' }] };
		assert.deepEqual(scheduleEntries([nba, europe, bleague, nbl]), [
			{ id: '0012600009', date: '2026-10-03' },
			{ id: 'U2026_213', date: '2026-12-13' },
			{ id: 'B2026_1', date: '2026-12-11' },
			{ id: 'N2026_7', date: '2026-12-13' },
		]);
		// An unknown shape contributes nothing, so the league runs without a window.
		assert.deepEqual(scheduleEntries([{ somethingElse: [] }]), []);
	});

	it('skips only games whose date is known and settled before the window', () => {
		const entries = [
			{ id: 'old', date: '2026-10-03' },
			{ id: 'edge', date: '2026-12-12' },
			{ id: 'today', date: '2026-12-13' },
			{ id: 'undated', date: null },
		];
		const { stale, dated, undated } = selectStaleIds(entries, '2026-12-13');
		assert.deepEqual([...stale], ['old', 'edge']);
		assert.equal(dated, 3);
		assert.equal(undated, 1);
	});

	it('writes and reads the manifest the transform pass uses', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'window-'));
		try {
			await writeWindowManifest(directory, { since: '2026-12-13', ids: ['b', 'a'] });
			const manifest = await readWindowManifest(directory);
			assert.equal(manifest.since, '2026-12-13');
			assert.deepEqual([...manifest.ids].sort(), ['a', 'b']);
			assert.deepEqual([...(await resolveWindowIds({ since: '2026-12-13', rawDirectory: directory }))], ['a', 'b']);
			// A pass with no window is unlimited, whatever the directory holds.
			assert.equal(await resolveWindowIds({ rawDirectory: directory }), null);
			assert.equal(await readWindowManifest(path.join(directory, 'missing')), null);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('keeps only the windowed captures and skips the manifest itself', () => {
		const files = ['_window.json', 'a.json', 'b.json', 'b.sportradar_widget.json', 'c.txt'];
		assert.deepEqual(filterWindowFiles(files, null), ['a.json', 'b.json', 'b.sportradar_widget.json']);
		assert.deepEqual(filterWindowFiles(files, new Set(['a'])), ['a.json']);
	});
});

describe('intraday window start', () => {
	it('starts one day before the oldest game that needs a refresh', () => {
		assert.equal(windowSince(['2026-12-13', '2026-12-14'], new Date('2026-12-14T01:00:00Z')), '2026-12-12');
	});

	it('widens for an old unresolved game', () => {
		assert.equal(windowSince(['2026-12-08'], new Date('2026-12-14T01:00:00Z')), '2026-12-07');
	});

	it('never starts after today, so a future fixture cannot hide today', () => {
		assert.equal(windowSince(['2026-12-20'], new Date('2026-12-14T01:00:00Z')), '2026-12-14');
	});

	it('returns nothing when no game date is known', () => {
		assert.equal(windowSince([], new Date('2026-12-14T01:00:00Z')), undefined);
	});
});
