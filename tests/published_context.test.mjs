import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { newestSettledDate, readPublishedContext, settledGameIds } from '../src/utils/publishedContext.mjs';

/**
 * @description Writes a temporary published-context file.
 * @param {string} directory - Temporary directory.
 * @param {Record<string, any>} leagues - League entries.
 * @returns {Promise<string>} File path.
 */
async function writeContext(directory, leagues) {
	const file = path.join(directory, 'published.json');
	await fs.writeFile(file, JSON.stringify({ generatedAt: '2026-12-14T00:00:00Z', leagues }), 'utf8');
	return file;
}

describe('published context', () => {
	it('skips only the games the catalog calls settled', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'published-'));
		try {
			const file = await writeContext(directory, {
				NBA: {
					season: '2026',
					games: [
						{ gameId: 'a', date: '2026-10-03', gameState: 'final' },
						{ gameId: 'b', date: '2026-12-13', gameState: 'forfeit' },
						{ gameId: 'c', date: '2026-12-13', gameState: 'scheduled' },
						{ gameId: 'd', date: '2026-12-13', gameState: 'live' },
					],
				},
			});
			const { ids, leagues, failed } = settledGameIds(readPublishedContext(file), 'nba');
			assert.deepEqual([...ids], ['a', 'b']);
			assert.deepEqual(leagues, ['NBA']);
			assert.deepEqual(failed, []);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('maps a runner to every league the registry gives it', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'published-'));
		try {
			const file = await writeContext(directory, {
				EUROLEAGUE: { games: [{ gameId: 'E1', gameState: 'final' }] },
				EUROCUP: { games: [{ gameId: 'U1', gameState: 'final' }] },
				BNXT: { games: [{ gameId: 'N1', gameState: 'final' }] },
				KORISLIIGA: { games: [{ gameId: 'F1', gameState: 'final' }] },
				NBA: { games: [{ gameId: 'a', gameState: 'final' }] },
			});
			const context = readPublishedContext(file);
			const europe = settledGameIds(context, 'europe');
			assert.deepEqual([...europe.ids].sort(), ['E1', 'F1', 'N1', 'U1']);
			assert.deepEqual([...settledGameIds(context, 'nba').ids], ['a']);
			// A runner with no entry contributes nothing rather than failing the run.
			assert.equal(settledGameIds(context, 'nbl').ids.size, 0);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('treats an unread league as unread, never as empty', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'published-'));
		try {
			const file = await writeContext(directory, {
				NBA: { season: '2026', error: 'NBA schedule answered 503' },
			});
			const { ids, leagues, failed } = settledGameIds(readPublishedContext(file), 'nba');
			assert.equal(ids.size, 0);
			assert.deepEqual(leagues, []);
			assert.deepEqual(failed, ['NBA']);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('names the newest settled date, which is where the refresh window starts', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'published-'));
		try {
			const file = await writeContext(directory, {
				NBA: {
					season: '2026',
					games: [
						{ gameId: 'a', date: '2026-12-11', gameState: 'final' },
						{ gameId: 'b', date: '2026-12-13', gameState: 'forfeit' },
						{ gameId: 'c', date: '2026-12-20', gameState: 'scheduled' },
						{ gameId: 'd', date: '', gameState: 'final' },
					],
				},
			});
			assert.equal(newestSettledDate(readPublishedContext(file), 'nba'), '2026-12-13');
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('has no window when the leagues could not be read', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'published-'));
		try {
			const file = await writeContext(directory, {
				NBA: { season: '2026', error: 'NBA schedule answered 503' },
			});
			assert.equal(newestSettledDate(readPublishedContext(file), 'nba'), undefined);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('refuses a file that is not a published context', async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'published-'));
		try {
			const file = path.join(directory, 'other.json');
			await fs.writeFile(file, JSON.stringify({ games: [] }), 'utf8');
			assert.throws(() => readPublishedContext(file), /not a published-context file/);
			assert.throws(() => readPublishedContext(path.join(directory, 'missing.json')), /could not be read/);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
});
