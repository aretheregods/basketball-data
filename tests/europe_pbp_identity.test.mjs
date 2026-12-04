import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { transformEurope } from '../src/scrapers/europe/europe_transform.mjs';
import { transformEuroleaguePbp } from '../src/scrapers/europe/pbp/EuroleaguePbpTransformer.mjs';
import { buildGamePlayerCrosswalk, summarizePlayerCrosswalk } from '../src/analysis/provider-player-crosswalk.mjs';
import { DatabaseSync } from 'node:sqlite';
import { applyVerifiedPlayerCrosswalk } from '../src/analysis/provider-player-crosswalk-sqlite.mjs';

// EuroLeague/EuroCup's feed has no period-start lineup event, so the box score's
// `IsStarter` flags are the declaration of the opening five. These fixtures assert
// stint timing, possession and clock behavior, so they carry that declaration
// instead of relying on which players happen to act first.
const DECLARED_BOX = {
	Stats: [
		{ Team: 'HOME', PlayersStats: ['H1', 'H2', 'H3', 'H4', 'H5'].map((id) => ({ Player_ID: id, IsStarter: 1, Team: 'HOME' })) },
		{ Team: 'AWAY', PlayersStats: ['A1', 'A2', 'A3', 'A4', 'A5'].map((id) => ({ Player_ID: id, IsStarter: 1, Team: 'AWAY' })) },
	],
};

function withDeclaredFive(payload) {
	const pbp = payload?.pbp && typeof payload.pbp === 'object' ? payload.pbp : {};
	return {
		...payload,
		pbp: { ...pbp, TeamA: 'HOME', CodeTeamA: 'HOME', TeamB: 'AWAY', CodeTeamB: 'AWAY' },
		box: payload?.box || DECLARED_BOX,
	};
}

function transformWithDeclaredFive(gameCode, payload) {
	return transformEuroleaguePbp(gameCode, withDeclaredFive(payload));
}

test('provider crosswalk matches only unique exact names in the supplied game and team scope', () => {
	const input = {
		leagueId: 'eurocup', providerNamespace: 'eurocup-official', gameId: 'U2026_1', seasonId: '2026', teamId: 'team-a',
		canonicalRows: [{ playerId: 'browne-gary', playerName: 'BROWNE, GARY' }],
		providerRows: [{ providerPlayerId: 'P009911', playerName: 'BROWNE, GARY', captureSha256: 'abc' }],
	};
	const [mapping] = buildGamePlayerCrosswalk(input);
	assert.equal(mapping.mapping_status, 'verified_exact_name');
	assert.equal(mapping.legacy_player_id, 'browne-gary');
	assert.equal(mapping.canonical_player_id, 'eurocup-official:P009911');
	assert.equal(mapping.source_capture_sha256, 'abc');
});

test('crosswalk preserves same-name provider identities and provider name changes as scoped aliases', () => {
	const firstGame = buildGamePlayerCrosswalk({
		leagueId: 'eurocup', providerNamespace: 'eurocup-official', gameId: 'U2026_1', seasonId: '2026', teamId: 'team-a',
		canonicalRows: [{ playerId: 'browne-gary', playerName: 'BROWNE, GARY' }],
		providerRows: [{ providerPlayerId: 'P009911', playerName: 'BROWNE, GARY', captureSha256: 'a' }],
	});
	const secondGame = buildGamePlayerCrosswalk({
		leagueId: 'eurocup', providerNamespace: 'eurocup-official', gameId: 'U2026_2', seasonId: '2026', teamId: 'team-b',
		canonicalRows: [{ playerId: 'browne-gary', playerName: 'BROWNE, GARY' }],
		providerRows: [{ providerPlayerId: 'P015182', playerName: 'BROWNE, GARY', captureSha256: 'b' }],
	});
	const renamed = buildGamePlayerCrosswalk({
		leagueId: 'eurocup', providerNamespace: 'eurocup-official', gameId: 'U2026_5', seasonId: '2026', teamId: 'team-c',
		canonicalRows: [{ playerId: 'cisse-bamba', playerName: 'Cisse Bamba' }],
		providerRows: [{ providerPlayerId: 'P014863', playerName: 'Cisse Bamba', captureSha256: 'c' }],
	});
	const priorName = buildGamePlayerCrosswalk({
		leagueId: 'eurocup', providerNamespace: 'eurocup-official', gameId: 'U2026_4', seasonId: '2026', teamId: 'team-c',
		canonicalRows: [{ playerId: 'tijani-bamba', playerName: 'Tijani Bamba' }],
		providerRows: [{ providerPlayerId: 'P014863', playerName: 'Tijani Bamba', captureSha256: 'd' }],
	});
	const summary = summarizePlayerCrosswalk([...firstGame, ...secondGame, ...renamed, ...priorName]);
	assert.equal(summary.legacyIdsWithMultipleProviderIds, 1);
	assert.equal(summary.providerIdsWithMultipleLegacyIds, 1);
	assert.equal(renamed[0].provider_player_id, 'P014863');
});

test('crosswalk rejects ambiguous duplicate names and records unmatched rows', () => {
	const mappings = buildGamePlayerCrosswalk({
		leagueId: 'eurocup', providerNamespace: 'eurocup-official', gameId: 'U2026_6', seasonId: '2026', teamId: 'team-a',
		canonicalRows: [
			{ playerId: 'same-name-a', playerName: 'Alex Smith' },
			{ playerId: 'same-name-b', playerName: 'Alex Smith' },
			{ playerId: 'not-in-provider', playerName: 'Missing Player' },
		],
		providerRows: [{ providerPlayerId: 'P000001', playerName: 'Alex Smith', captureSha256: 'abc' }],
	});
	assert.ok(mappings.some((row) => row.mapping_status === 'ambiguous'));
	assert.ok(mappings.some((row) => row.mapping_status === 'unmatched'));
	assert.equal(mappings.filter((row) => row.mapping_status === 'verified_exact_name').length, 0);
});

test('scratch crosswalk migration is additive and idempotent', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec('CREATE TABLE player_game_stats (game_id TEXT, player_id TEXT, PRIMARY KEY(game_id, player_id)); INSERT INTO player_game_stats VALUES (\'U2026_1\', \'browne-gary\')');
		const before = db.prepare('SELECT game_id, player_id FROM player_game_stats').all();
		const reportRows = buildGamePlayerCrosswalk({
			leagueId: 'eurocup', providerNamespace: 'eurocup-official', gameId: 'U2026_1', seasonId: '2026', teamId: 'team-a',
			canonicalRows: [{ playerId: 'browne-gary', playerName: 'BROWNE, GARY' }],
			providerRows: [{ providerPlayerId: 'P009911', playerName: 'BROWNE, GARY', captureSha256: 'abc' }],
		});
		assert.deepEqual(applyVerifiedPlayerCrosswalk(db, reportRows), { applied: 1, ignored: 0 });
		assert.deepEqual(applyVerifiedPlayerCrosswalk(db, reportRows), { applied: 1, ignored: 0 });
		assert.deepEqual(db.prepare('SELECT game_id, player_id FROM player_game_stats').all(), before);
		assert.equal(db.prepare('SELECT COUNT(*) AS count FROM provider_player_identity_crosswalk').get().count, 1);
	} finally { db.close(); }
});

test('EuroLeague and EuroCup box rows retain provider player IDs shared with PBP', async () => {
	const rawDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'europe-pbp-identity-'));
	const makeGame = (gameId, competitionId) => ({
		gameId, competitionId, seasonId: '2026', gameDate: '2026-01-01',
		homeTeam: { teamName: 'Home Club', teamId: 'HOM', score: 2, players: [
			{ playerId: 'P001234', playerName: 'PLAYER ONE', statistics: { pts: 2, min: '20:00' } },
			{ playerName: 'PLAYER TWO', statistics: { pts: 0, min: '10:00' } },
		] },
		awayTeam: { teamName: 'Away Club', teamId: 'AWY', score: 0, players: [
			{ playerId: 'P005678', playerName: 'PLAYER THREE', statistics: { pts: 0, min: '20:00' } },
		] },
	});
	try {
		await fs.writeFile(path.join(rawDirectory, 'euroleague.json'), JSON.stringify(makeGame('E2026_1', 'euroleague')));
		await fs.writeFile(path.join(rawDirectory, 'eurocup.json'), JSON.stringify(makeGame('U2026_1', 'eurocup')));
		const result = await transformEurope(rawDirectory, '2026', { competitions: ['euroleague', 'eurocup'] });
		const playerIdByName = new Map(result.players.map((row) => [row.player_name, row.player_id]));
		assert.equal(playerIdByName.get('PLAYER ONE'), 'P001234');
		assert.equal(playerIdByName.get('PLAYER THREE'), 'P005678');
		assert.equal(playerIdByName.get('PLAYER TWO'), 'player-two');
		const pbp = transformWithDeclaredFive('U2026_1', {
			seasonCode: 'U2026',
			pbp: { TeamA: 'Home Club', TeamB: 'Away Club', Rows: [{
				NUMBEROFPLAY: 1, PERIOD: 1, MARKERTIME: '09:30', PLAYTYPE: '2FGM',
				TEAM: 'HOM', PLAYER_ID: 'P001234', POINTS_A: 2, POINTS_B: 0, PLAYINFO: 'Player One made',
			}] },
		});
		assert.equal(playerIdByName.get('PLAYER ONE'), pbp.events[0].player_id);
	} finally {
		await fs.rm(rawDirectory, { recursive: true, force: true });
	}
});

test('European PBP OUT and IN event types create timed substitution stints', () => {
	const people = ['H1', 'H2', 'H3', 'H4', 'H5', 'A1', 'A2', 'A3', 'A4', 'A5'];
	const rows = people.map((playerId, index) => ({
		NUMBEROFPLAY: index + 1, PERIOD: 1, MARKERTIME: '09:00',
		PLAYTYPE: '2FGA', CODETEAM: index < 5 ? 'HOME' : 'AWAY', PLAYER_ID: playerId, PLAYER: `Player ${playerId}`,
		POINTS_A: 0, POINTS_B: 0,
	}));
	rows.push(
		{ NUMBEROFPLAY: 11, PERIOD: 1, MARKERTIME: '05:00', PLAYTYPE: 'IN', CODETEAM: 'HOME', PLAYER_ID: 'H6', PLAYER: 'Player H6' },
		{ NUMBEROFPLAY: 12, PERIOD: 1, MARKERTIME: '05:00', PLAYTYPE: 'OUT', CODETEAM: 'HOME', PLAYER_ID: 'H1', PLAYER: 'Player H1' },
		{ NUMBEROFPLAY: 13, PERIOD: 1, MARKERTIME: '04:59', PLAYTYPE: '2FGA', CODETEAM: 'HOME', PLAYER_ID: 'H2', PLAYER: 'Player H2', POINTS_A: 0, POINTS_B: 0 },
		{ NUMBEROFPLAY: 14, PERIOD: 1, MARKERTIME: '04:59', PLAYTYPE: '2FGM', CODETEAM: 'HOME', PLAYER_ID: 'H2', PLAYER: 'Player H2', POINTS_A: 2, POINTS_B: 0 },
		{ NUMBEROFPLAY: 15, PERIOD: 1, MARKERTIME: '04:59', PLAYTYPE: 'C', CODETEAM: 'HOME', PLAYER_ID: 'CO_B', PLAYER: null },
	);
	const result = transformWithDeclaredFive('U2026_1', {
		seasonCode: 'U2026',
		pbp: { TeamA: 'Home', TeamB: 'Away', Rows: rows },
	});
	const timedStints = result.stints.filter((stint) => stint.duration_seconds > 0);
	assert.ok(timedStints.length >= 2);
	assert.ok(result.stints.every((stint) => stint.duration_seconds >= 0));
	assert.equal(result.stints.reduce((sum, stint) => sum + stint.home_pts, 0), 2);
	assert.equal(result.events.at(-1).player_id, null);
	assert.ok(timedStints.some((stint) => JSON.parse(stint.home_lineup_hash).includes('H1')));
	assert.ok(timedStints.some((stint) => JSON.parse(stint.home_lineup_hash).includes('H6')));
});

test('European PBP carries the active lineup across period boundaries', () => {
	const rows = [];
	for (const [team, prefix] of [['HOME', 'H'], ['AWAY', 'A']]) {
		for (let index = 1; index <= 5; index++) {
			rows.push({
				NUMBEROFPLAY: rows.length + 1, PERIOD: 1, MARKERTIME: '09:00',
				PLAYTYPE: '2FGA', CODETEAM: team, PLAYER_ID: `${prefix}${index}`,
				PLAYER: `Player ${prefix}${index}`, POINTS_A: 0, POINTS_B: 0,
			});
		}
	}
	rows.push(
		{ NUMBEROFPLAY: 11, PERIOD: 1, MARKERTIME: '08:00', PLAYTYPE: '2FGA', CODETEAM: 'HOME', PLAYER_ID: 'H1', PLAYER: 'Player H1', POINTS_A: 0, POINTS_B: 0 },
		{ NUMBEROFPLAY: 12, PERIOD: 2, MARKERTIME: '10:00', PLAYTYPE: '2FGA', CODETEAM: 'HOME', PLAYER_ID: 'H2', PLAYER: 'Player H2', POINTS_A: 0, POINTS_B: 0 },
		{ NUMBEROFPLAY: 13, PERIOD: 2, MARKERTIME: '09:00', PLAYTYPE: '2FGA', CODETEAM: 'AWAY', PLAYER_ID: 'A2', PLAYER: 'Player A2', POINTS_A: 0, POINTS_B: 0 },
	);
	const result = transformWithDeclaredFive('U2026_2', { seasonCode: 'U2026', pbp: { Rows: rows } });
	const secondPeriodStint = result.stints.find((stint) => stint.period === 2 && stint.duration_seconds > 0);
	assert.ok(secondPeriodStint);
	assert.equal(JSON.parse(secondPeriodStint.home_lineup_hash).length, 5);
	assert.equal(JSON.parse(secondPeriodStint.away_lineup_hash).length, 5);
});

test('European stint possession estimate counts rebounds but excludes timeout markers', () => {
	const result = transformWithDeclaredFive('U2026_3', {
		seasonCode: 'U2026',
		pbp: { Rows: [
			{ NUMBEROFPLAY: 1, PERIOD: 1, MARKERTIME: '10:00', PLAYTYPE: 'BP', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 2, PERIOD: 1, MARKERTIME: '09:00', PLAYTYPE: '2FGA', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 3, PERIOD: 1, MARKERTIME: '09:00', PLAYTYPE: 'O', PLAYINFO: 'Off Rebound (1)', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 4, PERIOD: 1, MARKERTIME: '09:00', PLAYTYPE: 'FTM', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 5, PERIOD: 1, MARKERTIME: '09:00', PLAYTYPE: 'TOUT_TV', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 6, PERIOD: 1, MARKERTIME: '09:00', PLAYTYPE: 'TO', POINTS_A: 0, POINTS_B: 0 },
		] },
	});
	assert.equal(result.stints.length, 1);
	assert.equal(result.stints[0].possessions, 1.44);
});

test('European transformer preserves same-clock possession counts without treating them as exposure', () => {
	const result = transformWithDeclaredFive('U2026_4', {
		seasonCode: 'U2026',
		pbp: { Rows: [
			{ NUMBEROFPLAY: 1, PERIOD: 1, MARKERTIME: '10:00', PLAYTYPE: 'BP', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 2, PERIOD: 1, MARKERTIME: '10:00', PLAYTYPE: '2FGA', POINTS_A: 0, POINTS_B: 0 },
		] },
	});
	assert.equal(result.stints.length, 1);
	assert.equal(result.stints[0].duration_seconds, 0);
	assert.equal(result.stints[0].possessions, 1);
});

test('European blank-clock period markers use regulation start and end clocks', () => {
	const result = transformWithDeclaredFive('E2026_5', {
		seasonCode: 'E2026',
		pbp: { Rows: [
			{ NUMBEROFPLAY: 1, PERIOD: 1, PLAYTYPE: 'BP', PLAYINFO: 'Begin Period', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 2, PERIOD: 1, MARKERTIME: '09:00', PLAYTYPE: '2FGA', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 3, PERIOD: 1, PLAYTYPE: 'EP', PLAYINFO: 'End Period', POINTS_A: 0, POINTS_B: 0 },
		] },
	});
	assert.equal(result.events[0].seconds_remaining, 600);
	assert.equal(result.events.at(-1).seconds_remaining, 0);
	assert.equal(result.stints.reduce((sum, stint) => sum + stint.duration_seconds, 0), 600);
});

test('European raw events preserve provider sequence and clamp clock regressions', () => {
	const result = transformWithDeclaredFive('E2026_6', {
		seasonCode: 'E2026',
		pbp: { Rows: [
			{ NUMBEROFPLAY: 1, PERIOD: 1, PLAYTYPE: 'BP', PLAYINFO: 'Begin Period', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 2, PERIOD: 1, MARKERTIME: '09:00', PLAYTYPE: '2FGA', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 3, PERIOD: 1, MARKERTIME: '00:03', PLAYTYPE: 'TOUT', PLAYINFO: 'Time Out', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 4, PERIOD: 1, MARKERTIME: '00:20', PLAYTYPE: 'TOUT_TV', PLAYINFO: 'TV Time Out', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 5, PERIOD: 1, MARKERTIME: '00:20', PLAYTYPE: 'OUT', PLAYER_ID: 'P100', PLAYER: 'Player One', CODETEAM: 'HOME', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 6, PERIOD: 1, MARKERTIME: '00:20', PLAYTYPE: 'IN', PLAYER_ID: 'P200', PLAYER: 'Player Two', CODETEAM: 'HOME', POINTS_A: 0, POINTS_B: 0 },
			{ NUMBEROFPLAY: 7, PERIOD: 1, MARKERTIME: '00:21', PLAYTYPE: '2FGM', POINTS_A: 2, POINTS_B: 0 },
			{ NUMBEROFPLAY: 8, PERIOD: 1, MARKERTIME: '00:22', PLAYTYPE: 'FTM', POINTS_A: 3, POINTS_B: 0 },
			{ NUMBEROFPLAY: 9, PERIOD: 1, PLAYTYPE: 'EP', PLAYINFO: 'End Period', POINTS_A: 3, POINTS_B: 0 },
		] },
	});
	assert.ok(result.events.every((event, index, events) => index === 0 || events[index - 1].seconds_remaining >= event.seconds_remaining));
	assert.equal(result.events.find((event) => event.event_type === 'TOUT_TV')?.seconds_remaining, 3);
	assert.equal(result.events.at(-1)?.home_score, 3);
	assert.equal(result.stints.reduce((sum, stint) => sum + stint.duration_seconds, 0), 600);
});
