// What hosting costs: memory and processor of the live server, and of the pod server
// beside it, idle and with people typing at the settings people run it with. Takes about
// a minute, on Linux. `node test/cost.js`
import { readFileSync, readdirSync } from 'node:fs';
import { startCss } from './css.js';
import { join_, sleep, startLive, world } from './helpers.js';

const after = [];
const t = { after: (f) => after.push(f) };
const css = await startCss(4160);
try {
	const w = await world(css.base, await css.ready());
	const folder = await w.folder('cost');
	const live = await startLive(t, w, 4161, { SAVE_DEBOUNCE_MS: '2000', SAVE_MAX_WAIT_MS: '10000' });
	const podPid = readdirSync('/proc').find((p) => /^\d+$/.test(p) && (() => { try { return readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('-p\x004160\x00'); } catch { return false; } })());
	const use = (pid) => {
		const ticks = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
		return { cpu: (Number(ticks[11]) + Number(ticks[12])) / 100, mb: Math.round(Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1]) / 1024) };
	};
	const measure = async (label, seconds, work = () => {}) => {
		const pids = [live.child.pid, podPid];
		const before = pids.map(use);
		const end = Date.now() + seconds * 1000;
		while (Date.now() < end) {
			work();
			await sleep(200);
		}
		const now = pids.map(use);
		console.log(label, ...['live', 'pod'].map((n, i) => `| ${n}: ${now[i].mb} MB, ${(((now[i].cpu - before[i].cpu) / seconds) * 100).toFixed(1)}% of a core`));
	};
	await sleep(2000);
	await measure('nobody', 8);
	const clients = [];
	const type = () => clients.forEach((c) => c.text.insert(c.text.length, 'x'));
	for (const [notes, label] of [[1, '2 people, 1 note'], [10, '20 people, 10 notes']]) {
		for (let i = clients.length / 2; i < notes; i++) {
			const url = `${folder}n${i}.md`;
			await w.put(url, 'A line of an ordinary note.\n'.repeat(400));
			const two = [w.people.alice, w.people.team].map((who) => join_(t, live, who, url));
			await Promise.all(two.map((c) => c.synced()));
			clients.push(...two);
		}
		await measure(`${label}, all typing`, 20, type);
	}
} finally {
	for (const f of after.reverse()) await f();
	css.stop();
}
process.exit(0);
