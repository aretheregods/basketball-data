#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REVIEW_PROMPTS = {
	missed_field_goal: 'Using independent evidence, determine whether this miss ended the offensive possession or continued after an offensive rebound.',
	missed_one_shot_free_throw: 'Identify whether this one-shot attempt is an and-one, technical/flagrant exception, or another case; determine whether subsequent control ends the possession.',
	final_free_throw: 'Trace the complete free-throw trip and determine whether the final attempt ended the possession or a rebound continued it.',
	offensive_rebound: 'Verify the preceding miss and whether the rebound retained the same team possession.',
	defensive_rebound: 'Verify which team had control before and after the rebound and whether this ended a possession.',
	turnover: 'Verify the turnover team and the resulting change of control.',
	exception_foul: 'Link this technical/flagrant foul to its awarded free throw and determine the possession consequence.',
	period_end_last_event: 'Determine whether a possession was still live at the period boundary and how it should be counted.',
	unresolved_candidate_sequence: 'Review the candidate conflict against independent evidence; do not force a resolution if evidence is insufficient.',
};

function summarizeEvent(event, periodId, index) {
	return {
		periodId,
		periodEventIndex: index,
		eventId: event.eventId ?? null,
		clock: event.clock ?? null,
		eventType: event.eventType ?? null,
		eventSubType: event.eventSubType ?? null,
		teamId: event.entityId ?? null,
		personId: event.personId ?? null,
		personName: event.personName ?? null,
		success: typeof event.success === 'boolean' ? event.success : null,
		scores: event.scores ?? null,
	};
}

function classifyEvent(event, events, index) {
	const type = String(event.eventType ?? '').toLowerCase();
	const subtype = String(event.eventSubType ?? '').toLowerCase();
	if ((type === '2pt' || type === '3pt') && event.success === false) return 'missed_field_goal';
	if (type === 'freethrow') {
		const attempt = subtype.match(/^(\d+)of(\d+)$/i);
		if (attempt && attempt[1] === attempt[2]) {
			if (attempt[2] === '1' && event.success === false) return 'missed_one_shot_free_throw';
			return 'final_free_throw';
		}
	}
	if (type === 'rebound' && subtype === 'offensive') return 'offensive_rebound';
	if (type === 'rebound' && subtype === 'defensive') return 'defensive_rebound';
	if (type === 'turnover') return 'turnover';
	if (type === 'foul' && /technical|flagrant/i.test(subtype)) return 'exception_foul';
	if (index === events.length - 1) return 'period_end_last_event';
	return null;
}

/**
 * Builds a deterministic, unlabeled adjudication worksheet from preserved provider captures.
 *
 * @param {{ captureRoot: string, perCategory?: number }} input
 * @returns {Promise<{schemaVersion: number, purpose: string, sampling: Object, reviewerInstructions: string[], cases: Object[]}>}
 */
export async function buildKorisliigaPossessionReviewSample({ captureRoot, perCategory = 4 }) {
	if (!Number.isInteger(perCategory) || perCategory < 1) throw new Error('perCategory must be a positive integer');
	const files = (await readdir(captureRoot)).filter((name) => name.endsWith('-pbp.json')).sort();
	const grouped = new Map();
	for (const filename of files) {
		const filePath = path.join(captureRoot, filename);
		const bytes = await readFile(filePath);
		const payload = JSON.parse(bytes.toString('utf8'));
		const data = payload.data ?? payload;
		const fixture = data.banner?.fixture ?? data.fixture ?? {};
		const competitors = fixture.competitors ?? [];
		const home = competitors.find((team) => team.isHome) ?? competitors[0] ?? {};
		const away = competitors.find((team) => !team.isHome) ?? competitors[1] ?? {};
		for (const period of data.periodData ?? []) {
			const events = Array.isArray(period.events) ? period.events : [];
			for (let index = 0; index < events.length; index++) {
				const event = events[index];
				const category = classifyEvent(event, events, index);
				if (!category) continue;
				const rows = grouped.get(category) ?? [];
				const start = Math.max(0, index - 3);
				const end = Math.min(events.length, index + 4);
				rows.push({
					category,
					reviewPrompt: REVIEW_PROMPTS[category],
					gameLabel: filename.replace(/-pbp\.json$/, ''),
					providerFixtureId: fixture.id ?? fixture.fixtureId ?? null,
					teams: { home: { id: home.entityId ?? null, name: home.name ?? null }, away: { id: away.entityId ?? null, name: away.name ?? null } },
					sourceFile: filename,
					immutablePayloadSha256: createHash('sha256').update(bytes).digest('hex'),
					targetEvent: summarizeEvent(event, period.periodId, index),
					context: events.slice(start, end).map((contextEvent, offset) => ({
						relativeIndex: start + offset - index,
						isTarget: start + offset === index,
						event: summarizeEvent(contextEvent, period.periodId, start + offset),
					})),
					reviewer: { possessionTeamId: null, possessionEndEventId: null, independentEvidence: null, notes: null },
				});
				grouped.set(category, rows);
			}
		}
	}

	const cases = [];
	for (const [category, rows] of grouped.entries()) {
		const selected = [];
		const usedGames = new Set();
		for (const row of rows) {
			if (usedGames.has(row.gameLabel)) continue;
			selected.push(row);
			usedGames.add(row.gameLabel);
			if (selected.length >= perCategory) break;
		}
		if (selected.length < perCategory) {
			for (const row of rows) {
				if (selected.includes(row)) continue;
				selected.push(row);
				if (selected.length >= perCategory) break;
			}
		}
		cases.push(...selected.map((row, index) => ({ ...row, caseId: `${category}-${String(index + 1).padStart(2, '0')}` })));
	}
	return {
		schemaVersion: 1,
		purpose: 'Human possession-boundary adjudication. Event-flow candidate labels and box-score formulas are hypotheses, not truth.',
		sampling: { method: 'deterministic filename and provider event order; select distinct games per category before repeat games', perCategory, caseCount: cases.length, sourceFiles: files.length },
		reviewerInstructions: [
			'Review each sequence against independent provider video, an official event record, or documented provider semantics that establish control.',
			'Leave reviewer fields null when the available evidence cannot establish the possession boundary.',
			'Do not use the paired box-score possession formula as independent ground truth.',
			'Keep this generated worksheet immutable; put completed labels in a separate versioned file with reviewer, timestamp, and evidence reference.',
		],
		cases,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const captureRoot = process.argv[2] ?? 'data/raw/provider-native-captures/korisliiga-widget-sample-2026-11-30';
	const outputPath = process.argv[3] ?? '/tmp/korisliiga-possession-review-sample.json';
	const perCategory = Number(process.argv[4] ?? 4);
	const sample = await buildKorisliigaPossessionReviewSample({ captureRoot, perCategory });
	await writeFile(outputPath, `${JSON.stringify(sample, null, 2)}\n`, { flag: 'wx' });
	console.log(JSON.stringify({ outputPath, sampling: sample.sampling, categories: Object.fromEntries([...new Set(sample.cases.map((row) => row.category))].map((category) => [category, sample.cases.filter((row) => row.category === category).length])) }, null, 2));
}
