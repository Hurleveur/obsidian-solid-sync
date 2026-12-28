# Live co-editing experiments

Throwaway experiments behind `docs/research/live-co-editing.md`, kept so the measurements can be repeated. They are not part of the plugin or its test suites. Everything runs on localhost with throwaway accounts.

Copy this folder to a scratch place and run there, because it needs packages the plugin does not depend on:

```bash
npm init -y && npm pkg set type=module
npm i @solid/community-server@7 yjs @hocuspocus/server @hocuspocus/provider ws diff-match-patch y-codemirror.next @codemirror/state @codemirror/view
```

- `node notif.mjs`: which changes the pod server announces, and to whom.
- `node etag.mjs`: whether `If-Match` refuses a stale save, also within one second.
- `node merge.mjs`: two people typing, offline edits, outside edits, doubled initial text.
- `node pod.mjs`: admission by the pod's own access list, saving back, outside edits, collisions. Needs the plugin's test bundle (README, Tests) copied beside it as `plugin.mjs`.
- `xvfb-run -a node obs.mjs`: two real Obsidian windows typing in one note. Needs Linux, Obsidian at `/opt/obsidian/obsidian`, `WAYLAND_DISPLAY` unset, and `obs-plugin.js` bundled first: `npx esbuild obs-plugin.js --bundle --format=cjs --platform=browser --external:obsidian --external:@codemirror/state --external:@codemirror/view --outfile=obs-main.js`.
