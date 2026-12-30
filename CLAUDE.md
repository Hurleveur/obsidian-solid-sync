# obsidian-solid-sync

`AGENTS.md` is the upstream Obsidian sample's generic guidance. This file is what
is true about *this* plugin.

## Testing

- `node test/run.mjs [suite…]` builds the bundles, starts a throwaway Community Solid
  Server and runs the suites. Two halves at once: build first, then `NO_BUILD=1` and a
  different `PORT` for each. Never test against a hand-written server stub.
- `public.mjs`, `restore.mjs` and `e2e.mjs` need a pod **root** — they assert on
  `README` and `profile/`, which a bare scratch subcontainer does not have.
- `repoint.mjs` needs two containers. Client credentials are minted per WebID, so
  use two folders inside one pod, never two pods.
- `e2e.mjs` section 12 needs a pod you genuinely cannot write to. A local CSS root
  sends no `WAC-Allow`, which reads as writable — leave `POD_URL_2` unset instead.
- A suite that builds `plugin.settings` by hand is missing every key added since it
  was written. A `runSync` that reads one straight out costs the whole container.
- Confirm a new sync test fails with its fix removed. A repoint scenario built on an
  untouched file passes either way — the plain pull branch rewrites state on its own.
- The stub is the *host*, not the server: it may fake what Obsidian does to us.
  `vault.unindexed` holds paths on disk the index denies, and `create` throws on an
  existing path, both as the real vault behaves.
- The stub's `requestUrl` has no HTTP cache and its `TFile.stat` is a snapshot; real
  Obsidian has both. `test/conflict.mjs` wraps `fetch` and `vault.file` to model them.
- A bug only reproducible in real Obsidian is still reproducible here — model the API
  difference in the stub rather than concluding the plugin logic is clean.

- `test/live-plugin.mjs` and `test/live-obsidian.mjs` drive real Obsidian under xvfb, outside `run.mjs`. Run both after touching `src/live*.ts` or the way `sync.ts` holds a note.

## Sync invariants

- A note open in a live session is left alone on both sides and kept in `plugin.held`, which every scoped run visits again. A run that dropped it would leave the last text unpulled.
- `state` is keyed by vault path, not by URL. Anything reading `state[path]` must
  check the entry's `url` still starts with this pod's root.
- Anything walking `state` under a pod's folder must skip `claimed()` paths — a
  nested pod's entries name its own container and are not this pod's to drop.
- Record the local mtime `writeFile` returns, never one read off a `TFile` captured
  before the write; the pre-write stat makes the pull read as a local edit.
- Every GET a sync decision reads carries `NO_CACHE` — desktop `requestUrl` is cached,
  and a pre-push listing reads a note just pushed as deleted on the pod.
- Take a pushed file's mtime before reading its body; `TFile.stat` is live.
- Nothing in the per-path loop may throw out of it. One resource failing must cost
  that resource only — it used to end the container, silently, on every later run.
- Every path a run leaves alone or removes must say so — a `report.skipped` line or
  a `report.deleted*` counter. The summary string carries counts only. A skip naming
  a folder rather than a file means a whole pod was unreachable, nothing less.
- A trash that empties a folder trashes the folder (`pruneEmptyFolders`): only ancestors
  of a note this run trashed, emptiness read from `adapter.list`, never the pod folder.
- A container whose listing failed freezes every path under it for the run (`frozen()`
  in `syncPod`): absent from `remote`, it would otherwise read as deleted on the pod.
- An ignored path is the one exception: counted in `report.ignored`, never listed.
  The skip list is what the user must act on, and a rule working is not that.
- A pod folder is a *prefix*, `podPrefix()`: `Pod/` for a folder, `''` for the vault
  root, which is what `/` in the box means. `''` in the settings is an unset row and
  must never reach it — read as the root it would sync the whole vault.
- Nothing under a dot-folder inside the synced folder ever syncs, and that is not a
  setting: `.obsidian/plugins/solid-sync/data.json` holds the pod credentials.
- A pod name is not a vault name: `:` `?` `*` `"` `<` `>` `|` are legal in a URL and
  rejected by Obsidian. Assume any single write can fail on a name the pod accepted.
- `getFileByPath`/`getFiles` answer from Obsidian's index, `adapter.exists` from the
  disk, and they disagree — `create` throws on a path already on disk. Check both.
- Removing a pod row must drop its state entries (`ownedBy`), or they strand under a
  folder no run visits again.
- A scoped run (`runSync(plugin, true)`, what an edit triggers) decides a path only
  against a listing of its own folder. Its dirty set comes from state, not events.
  A 404 there may be a missing pod: it never trashes or deletes on one.

- Every PUT is conditional: `If-Match` with the etag of the pod copy just read, or
  `If-None-Match: *` for a new note. A 412 means someone wrote in between: compare again,
  never resend without the condition.
- A change announced by a pod (`runSync(plugin, [urls])`) is read even when `modified` is
  equal: it has whole seconds, and two edits fit in one.

## The runner (`src/headless/`)

- It is the same engine with `src/headless/obsidian.ts` in place of Obsidian. A new
  Obsidian call in `sync.ts`, `team.ts`, `share.ts` or `history.ts` needs its stand-in there.
- `data.json` has two writers. Both save through `mergeData` (`src/merge.ts`): only what
  that side changed since it last read the file, with the plugin winning. Never write the
  whole object from memory.
- A folder subscription announces notes created or deleted in it, never edited ones. An
  edit is announced only to a subscription on that note, or by the writer's sync log.

## Installing a build

- `npm run build` also makes `headless.cjs`; attach it to the release beside `main.js`.
- Copy `main.js` and `manifest.json` into **both** plugin dirs of
  `~/Documents/GitHub/sandbox-office-vault`: `.obsidian/plugins/solid-sync/` (live,
  gitignored) and `.obsidian_template/plugins/solid-sync/` (tracked). Never `data.json`.
- Obsidian caches plugin code — a new `main.js` does nothing until the plugin is
  disabled and re-enabled.
- That vault is a shared repo and is usually dirty with other people's work. Stage
  only the files you changed.

## Credentials

- Never copy `clientId`/`clientSecret` out of a vault's `data.json` into a scratch
  file, command line or env. Mint throwaway ones against a local CSS instead.
- Redact `clientSecret` whenever quoting `data.json`.
