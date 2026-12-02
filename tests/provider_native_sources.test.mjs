import test from 'node:test';
import assert from 'node:assert/strict';
import {
	createStatsBoxScoreSource,
	getProviderNativeSource,
	listProviderNativeSources,
	registerProviderNativeSource,
} from '../src/utils/providerNativeSources.mjs';

test('nba and wnba are registered capture sources and build their own endpoint', () => {
	assert.deepEqual(listProviderNativeSources(), ['nba', 'wnba']);
	const nba = getProviderNativeSource('nba');
	const wnba = getProviderNativeSource('wnba');
	assert.ok(nba && wnba);
	assert.match(nba.buildCaptureUrl('0012500001'), /^https:\/\/stats\.nba\.com\/stats\/boxscoreadvancedv3\?/);
	assert.match(wnba.buildCaptureUrl('1022600001'), /^https:\/\/stats\.wnba\.com\/stats\/boxscoreadvancedv3\?/);
	assert.match(nba.buildCaptureUrl('0012500001'), /GameID=0012500001/);
	assert.match(nba.buildCaptureUrl('0012500001'), /SeasonType=Regular\+Season/);
	assert.equal(nba.databasePath.endsWith('data/SQL/NBA.sqlite'), true);
});

test('a league without a registered source is reported rather than fetched', () => {
	assert.equal(getProviderNativeSource('nbl'), null);
	assert.equal(getProviderNativeSource('bleague'), null);
});

test('a source definition cannot be incomplete or shadow an existing league', () => {
	assert.throws(() => registerProviderNativeSource({ code: 'nbl' }), /needs buildCaptureUrl and normalizePayload/);
	assert.throws(() => registerProviderNativeSource({ code: '' }), /non-empty code/);
	assert.throws(() => registerProviderNativeSource(getProviderNativeSource('nba')), /already registered: nba/);
});

test('a different provider payload can be added without touching the capture pipeline', () => {
	const source = registerProviderNativeSource({
		...createStatsBoxScoreSource({
			code: 'test-league', host: 'https://example.test', referer: 'https://example.test/',
			databasePath: '/tmp/test-league.sqlite',
		}),
		normalizePayload: () => null,
	});
	assert.equal(getProviderNativeSource('test-league').normalizePayload({}), null);
	assert.deepEqual(listProviderNativeSources(), ['nba', 'test-league', 'wnba']);
	assert.equal(source.code, 'test-league');
});
