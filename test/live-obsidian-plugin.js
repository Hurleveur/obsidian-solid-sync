// The smallest plugin around src/live.ts, loaded into a real Obsidian by live-obsidian.mjs.
import { Plugin } from 'obsidian';
import { LiveSessions, makeTicket } from '../src/live.ts';
import { login } from '../live-server/login.js';

export default class extends Plugin {
	onload() {
		window.lt = {
			statuses: [],
			conflicts: [],
			left: [],
			unsynced: false,
			init: async ({ server, issuer, id, secret, name, color, offlineLimitMs }) => {
				const me = await login(issuer, id, secret);
				this.live = new LiveSessions({
					server,
					ticket: (url) => makeTicket(me.token(), me.proof, url),
					name,
					color,
					offlineLimitMs,
					onStatus: (url, status) => window.lt.statuses.push(status),
					onConflict: (url, text) => window.lt.conflicts.push(text),
					hasUnsyncedEdits: () => window.lt.unsynced,
					beforeLeave: async (url, text, acknowledged) => {
						// Slow on purpose, so a rejoin during the leave is exercised.
						await new Promise((r) => setTimeout(r, 200));
						window.lt.left.push({ url, text, acknowledged });
					},
				});
				this.registerEditorExtension(this.live.extension);
				this.register(() => this.live.destroy());
				window.lt.live = this.live;
			},
			open: async (path, split) => {
				const leaf = split ? this.app.workspace.getLeaf('split') : this.app.workspace.getLeavesOfType('markdown')[0] ?? this.app.workspace.getLeaf(false);
				await leaf.openFile(this.app.vault.getFileByPath(path), { state: { mode: 'source', source: false } });
				this.app.workspace.setActiveLeaf(leaf, { focus: true });
			},
			views: () => this.app.workspace.getLeavesOfType('markdown').map((l) => l.view.editor.cm),
		};
	}
}
