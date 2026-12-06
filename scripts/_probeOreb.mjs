import fs from 'node:fs';
import path from 'node:path';

const mean = (xs) => Number((xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)).toFixed(3));
const seasons = {};
for (const year of ['2021', '2022', '2024', '2025', '2026']) {
	const dir = `data/raw/nbl/pbp/${year}`;
	const s = seasons[year] ||= { games: 0, boxTeam: [], live: [], dead: [], liveNamed: [] };
	for (const f of fs.readdirSync(dir)) {
		let j;
		try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
		const rows = (j.data.team_match_statistics || []).filter((r) => String(r.period) === '0');
		if (rows.length !== 2) continue;
		s.games += 1;
		const players = j.data.player_match_statistics || [];
		const pbp = j.data.play_by_play || [];
		for (const team of rows) {
			const name = String(team.team?.name || '');
			const playerSum = players.filter((p) => String(p.team?.name || '') === name && String(p.period) === '0')
				.reduce((a, p) => a + Number(p.offensive_rebounds || 0), 0);
			s.boxTeam.push(Number(team.offensive_rebounds || 0) - playerSum);
			let live = 0;
			let dead = 0;
			let liveNamed = 0;
			for (const [index, e] of pbp.entries()) {
				if (String(e.action_type || '').toLowerCase() !== 'rebound') continue;
				if (String(e.sub_type || '').toLowerCase() !== 'offensive') continue;
				const prev = pbp[index - 1];
				const prevFreeThrow = String(prev?.action_type || '').toLowerCase().includes('freethrow')
					|| String(prev?.action_type || '').toLowerCase().includes('free throw');
				const isTeamish = !e.player || typeof e.player === 'string' || !e.player.full_name;
				const ownTeam = String(e.team?.name || '') === name;
				if (isTeamish && (ownTeam || !e.team)) {
					if (prevFreeThrow) dead += 1;
					else live += 1;
				}
				if (!isTeamish && ownTeam && !prevFreeThrow) liveNamed += 1;
			}
			s.live.push(live);
			s.dead.push(dead);
			s.liveNamed.push(liveNamed);
		}
	}
}
for (const [year, s] of Object.entries(seasons)) {
	console.log(year, JSON.stringify({
		games: s.games,
		boxTeam: mean(s.boxTeam),
		live: mean(s.live),
		dead: mean(s.dead),
		liveNamed: mean(s.liveNamed),
	}));
}
