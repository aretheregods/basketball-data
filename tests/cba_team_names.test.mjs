import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCbaAbbreviations, buildCbaTeamLabels, cbaTeamDisplayName } from '../src/scrapers/cba/cba_team_names.mjs';

test('a canonical slug becomes the catalog display name', () => {
	assert.equal(cbaTeamDisplayName('guangdong-tigers'), 'Guangdong Tigers');
	assert.equal(cbaTeamDisplayName('beijing-royal-fighters'), 'Beijing Royal Fighters');
	// A slug the mapping file has never resolved stays as published; nothing is transliterated.
	assert.equal(cbaTeamDisplayName('上海玄鸟'), '上海玄鸟');
	assert.equal(cbaTeamDisplayName(''), '');
});

test('every Latin slug gets its own three-letter code', () => {
	const slugs = [
		'guangdong-tigers', 'guangzhou-lions', 'beijing-ducks', 'beijing-royal-fighters',
		'shandong-golden-stars', 'shanghai-sharks', 'shanxi-brave', 'zhejiang-golden-bulls',
		'zhejiang-lions',
	];
	const codes = buildCbaAbbreviations(slugs);
	assert.equal(codes.get('guangdong-tigers'), 'GUA');
	assert.equal(codes.get('guangzhou-lions'), 'GUN');
	assert.equal(codes.get('beijing-ducks'), 'BEI');
	assert.equal(codes.get('beijing-royal-fighters'), 'BEJ');
	const latin = [...codes.values()].filter(Boolean);
	assert.equal(new Set(latin).size, latin.length, 'no two teams may print the same code');
	for (const code of latin) assert.match(code, /^[A-Z]{3}$/);
});

test('a Chinese-only slug gets no code rather than a made-up one', () => {
	const codes = buildCbaAbbreviations(['上海玄鸟']);
	assert.equal(codes.get('上海玄鸟'), null);
});

test('labels pair the name with the code for every curated slug', () => {
	const labels = buildCbaTeamLabels(['guangdong-tigers']);
	assert.deepEqual(labels.get('guangdong-tigers'), { name: 'Guangdong Tigers', abbreviation: 'GUA' });
});
