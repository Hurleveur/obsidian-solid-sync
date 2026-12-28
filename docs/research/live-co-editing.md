# Live co-editing of notes stored in a Solid pod

Researched 2026-12-28 by reading source code, specifications, documentation, licence files and issue trackers, then tested the same day on local servers (see [Measured](#measured)). Statements are marked **[source]** (read in the cited page or code), **[inference]** (reasoning from those sources), **[measured]** (seen in an experiment) or **[untested]** (still needs one).

## The answer

Typing together needs two things. A CRDT (a data structure that merges concurrent edits without a central lock) holds the text while people type, and a fast channel carries each keystroke and cursor to the others. A Solid pod is good at neither: it stores whole files and announces that something changed. So the pod should stay the lasting copy, and a small self-hosted service should carry the live session.

**Recommendation [inference]:** add live sessions to this plugin, using [Yjs](https://github.com/yjs/yjs) for the CRDT, [y-codemirror.next](https://github.com/yjs/y-codemirror.next) for the editor and cursors, and a [Hocuspocus](https://github.com/ueberdosis/hocuspocus) server next to the pod server. No ready-made product admits people according to the pod's own access lists, and every one of them keeps its own accounts and its own copy of the notes.

The design. Points 1 to 4 worked in a local experiment **[measured]**, except the repeated check in point 2 and the three-way merge's handling of a same-word clash, described under Measured. Points 5 and 6 are **[untested]**:

1. The live server has its own WebID. A folder becomes co-editable when its owner grants that WebID read and write on it. Without the grant, the server cannot touch the folder.
2. To join, a client proves its identity with its Solid-OIDC token and a DPoP proof (a signature that shows the sender holds the key the token is bound to), made for a `HEAD` request on the note. The live server forwards both to the pod, which verifies them itself, and reads the `WAC-Allow` header, which says whether this person may read or write. The server repeats the check during the session.
3. Only the server loads a note into the session (from the pod) and only the server writes it back. Clients never insert initial content, which removes the usual cause of duplicated text.
4. The server subscribes to the pod's notifications for each open note. When something else writes the file (an AI assistant, another sync), it merges the change into the session with a three-way diff against the last version it wrote.
5. The existing sync in this plugin must leave a note alone while it is in a live session, and record the new state when the session ends.
6. The server keeps its CRDT state on disk. Rebuilding a session from Markdown while a client still holds the old CRDT state would append the whole note a second time.

An optional cheaper step: try [EVC Team Relay](https://github.com/entire-vc/evc-team-relay) on a copy of a folder that this plugin does not sync, to learn how live editing feels to the team before building it.

## Comparison

| Option | Plugin and server licence | Fully self-hosted | Admits by pod access | Mobile | Latest release | Main reason against |
| --- | --- | --- | --- | --- | --- | --- |
| Yjs + Hocuspocus, built into this plugin (recommended) | MIT, MIT | Yes | Yes [measured locally] | Expected [untested] | Hocuspocus 4.11.0, 2026-12-16 | Has to be built and hardened |
| EVC Team Relay | MIT, Apache-2.0 | Yes | No, own accounts | Declared | plugin 0.1.38, 2026-11-27; server 1.14.0, 2026-12-27 | Second account system and second copy; young |
| Relay | MIT, MIT | No: login and permissions are Relay's closed cloud service | No | Declared | plugin 0.8.13, 2026-11-26 | Company control server; free up to 3 users |
| Peerdraft | GPL-3.0, no published server | No | No | Declared | 2.25.2, 2026-11-03 | Company server |
| Collab (peer to peer) | MIT, self-hostable signalling | Yes | No: whoever has the link | Not checked | 1.0.8, 2026-12-07 | Anyone with the URL can join |
| YAOS | 0BSD | On your own Cloudflare account only | No: one server token | Declared | 2.1.1, 2026-08-27 | Needs Cloudflare; no per-note access |
| The pod as the live channel | | Yes | Yes | Yes | | Many small files and requests; no presence channel |

"Declared" means the plugin manifest says `isDesktopOnly: false`; it was not tried on a phone. Release dates come from each repository's GitHub releases page.

## Measured

Local servers on one Linux machine, Community Solid Server 7, Hocuspocus 4.11.0, Yjs 13.6.33, Obsidian 1.12.7. The scripts are in `test/live-spike/`.

| Question | Result |
| --- | --- |
| Two real Obsidian windows typing in one note at once | Same text in both, nothing lost, each sees the other's cursor, both files saved as identical plain Markdown |
| A program rewrites the note's file inside one of those vaults | The change reached both windows, nothing doubled |
| Admission by the pod's access list | Read-write member can type, read-only member can only watch, a stranger is refused and receives nothing, a removed member fails the next check |
| What the live server could do with a join ticket | Presented twice it is refused (`401`); used to write as that person it is refused (`401`) |
| Saving back to the pod | Typing arrives as plain Markdown |
| An outside edit on the pod during a session | In the session after about 120 ms |
| Eight rounds of two typists plus an outside writer | Every edit present exactly once, pod and session identical |
| Text typed offline | Merged on reconnect |
| Both clients load the file themselves, then connect | **Text doubled** ("HelloHello"): only the server may load the note |
| A person and an outside edit change the same word | **The outside edit won and the person's word vanished with no warning**: the build must detect this, keep the replaced text and tell them |
| Editing a note, heard on its folder | Nothing. Only the note's own subscription hears it, so each open note needs its own |

`@y/websocket-server` 0.1.5 installed next to `yjs` 13 failed with `store.getClock is not a function`; Hocuspocus worked.

## 1. Existing Obsidian co-editing plugins

### Relay

- The plugin is [MIT](https://github.com/No-Instructions/Relay/blob/main/LICENSE) and the [server](https://github.com/No-Instructions/relay-server) (a fork of y-sweet) carries an MIT licence file too. **[source]**
- The server's README says: the control plane that handles login and permissions "is not open source", and "using a Self-Hosted Relay Server with more than 3 collaborators requires a paid license" ([README](https://github.com/No-Instructions/relay-server#self-hosting)). The [hosting documentation](https://docs.relay.md/features/hosting-options/) confirms that accounts and permissions stay in Relay's cloud. **[source]**
- The self-hosting template asks operators to keep the server on a private network, warns that the control plane could otherwise issue itself access, and reserves the right to drop a publicly exposed server from the network ([relay-server-template](https://github.com/No-Instructions/relay-server-template)). That rules it out for a team that is not on one private network. **[source, last sentence inference]**
- Plans as announced on 2025-11-19: free up to 3 users, Hobby $5 a month up to 6 users, Starter $6 per user per month ([announcement](https://relay.md/updates/new-plans-pricing)). Current prices may differ. **[source]**
- External edits: the README says edits made on disk by other editors, scripts or AI agents sync back ([README](https://github.com/No-Instructions/Relay#readme)). **[source]**
- Other sync tools: the documentation says not to let two sync services cover the same folders ([guide](https://docs.relay.md/guides/using-relay-with-other-sync-services/), read through a search excerpt). **[source]**

### Peerdraft

- The plugin is [GPL-3.0](https://github.com/peerdraft/obsidian-plugin/blob/main/LICENSE). The [organisation](https://github.com/peerdraft) publishes no server repository, and the plugin's default endpoints are all on `peerdraft.app` ([settings.ts](https://github.com/peerdraft/obsidian-plugin/blob/main/src/settings.ts)). **[source]**
- Its README describes short encrypted peer-to-peer sessions and persistent shares stored on its server, a free tier of 10 persistent shares, and only the share's creator needing an account ([README](https://github.com/peerdraft/obsidian-plugin#readme)). It states that changes from AI tools or external editors are detected. **[source]**

### EVC Team Relay

- Server [Apache-2.0](https://github.com/entire-vc/evc-team-relay/blob/main/LICENSE), plugin [MIT](https://github.com/entire-vc/evc-team-relay-obsidian/blob/main/LICENSE). Docker Compose brings up Postgres, MinIO, a control plane, a relay server (y-sweet based), web publishing and Caddy ([docker-compose.yml](https://github.com/entire-vc/evc-team-relay/blob/main/infra/docker-compose.yml)). **[source]**
- Billing is off by default (`billing_enabled` is `False`, [config.py](https://github.com/entire-vc/evc-team-relay/blob/main/apps/control-plane/app/core/config.py)). **[source]** That a self-hosted instance therefore has no limits is **[inference]**.
- Login is email and password, or one OIDC provider ([config.py](https://github.com/entire-vc/evc-team-relay/blob/main/apps/control-plane/app/core/config.py)). The code reads user details from `<issuer>/api/userinfo`, the path one particular identity server uses ([oauth_service.py](https://github.com/entire-vc/evc-team-relay/blob/main/apps/control-plane/app/services/oauth_service.py)), and requests the `email` scope. **[source]** So Community Solid Server is unlikely to work as its identity provider without code changes. **[inference, untested]**
- Shares are a document or a folder, with viewer or editor members, held in its own database ([models.py](https://github.com/entire-vc/evc-team-relay/blob/main/apps/control-plane/app/db/models.py)). The pod's access lists play no part. **[source]**
- External edits: a rewrite of an open note is applied to the CRDT as a diff; if the CRDT moved meanwhile, the replaced text is kept in a conflict copy ([externalDiskChange.ts](https://github.com/entire-vc/evc-team-relay-obsidian/blob/main/src/externalDiskChange.ts)). **[source]**
- It could sit beside this plugin only on separate folders. **[inference]**

### Others found

The [community plugin list](https://github.com/obsidianmd/obsidian-releases/blob/master/community-plugins.json) and GitHub search show many recent, small projects. None that I looked at uses Solid identity. Only the README or metadata was read for these.

- [Collab](https://github.com/filipesilva/obsidian-collab) (MIT): encrypted peer to peer; files sync only between peers that are online, and anyone with the URL can sync.
- [YAOS](https://github.com/kavinsood/yaos) (0BSD): the most popular of the small ones; the server is a Cloudflare Worker and every vault on it shares one server token.
- [Kurotsuki Sync](https://github.com/Kurotsuki-Studio/Kurotsuki-Sync) and its [server](https://github.com/Kurotsuki-Studio/Kurotsuki-Sync-Server) (both MIT): Yjs over WebSocket with its own roles; first released late 2026.
- [Collab Notes](https://github.com/delfinchiknakite-netizen/collab-notes-obsidian) (MIT, server in the same repository): email accounts, link sharing; its README advises against running another file-sync tool on the same vault during testing.
- [TandemSync](https://github.com/glaucolucena/tandemsync) (MIT plugin): created a week before this research.
- [Vault Rooms](https://github.com/DNDark12/vault-rooms) (MIT): desktop only, trusted local network only.
- [mycel](https://github.com/johnnyjack123/mycel) (AGPL-3.0), [Havemind](https://github.com/MikolajSapek/obsidian-havemind) (Apache-2.0): very young.

## 2. Building blocks

| Block | Licence | State | Authentication hook | Persistence |
| --- | --- | --- | --- | --- |
| [Yjs](https://github.com/yjs/yjs) | [MIT](https://github.com/yjs/yjs/blob/main/LICENSE) | 13.6.33, 2026-09-23 | none (library) | none (library) |
| [y-codemirror.next](https://github.com/yjs/y-codemirror.next) | [MIT](https://github.com/yjs/y-codemirror.next/blob/main/LICENSE) | 0.3.6, 2026-08-18 | none (editor binding with cursors) | none |
| [Hocuspocus](https://github.com/ueberdosis/hocuspocus) | [MIT](https://github.com/ueberdosis/hocuspocus/blob/main/LICENSE.md) | 4.11.0, 2026-12-16 | [`onAuthenticate`, `onTokenSync`](https://tiptap.dev/docs/hocuspocus/server/hooks), per-connection read-only | [`onLoadDocument`, `onStoreDocument`](https://tiptap.dev/docs/hocuspocus/server/hooks), retried on failure |
| [y-websocket](https://github.com/yjs/y-websocket) + [server](https://github.com/yjs/y-websocket-server) | MIT | client 3.1.0, 2026-08-06; server 0.1.2, 2026-02-18 | a comment showing where to add it ([server.js](https://github.com/yjs/y-websocket-server/blob/main/src/server.js)) | basic; the README calls it a development server |
| [y-sweet](https://github.com/jamsocket/y-sweet) | [MIT](https://github.com/jamsocket/y-sweet/blob/main/LICENSE) | 0.9.1, 2025-09-16; last push 2025-12-04 | tokens issued by your own backend | S3 or disk |
| [y-webrtc](https://github.com/yjs/y-webrtc) | MIT | 10.3.0, 2023-12; last push 2024-04 | a shared room password only | none |

**Which lets a server check a Solid login?** None does it out of the box. Hocuspocus gives the cleanest place for it: `onAuthenticate` receives a token string the client chooses, `onTokenSync` rechecks it during a session, and `connection.readOnly` enforces read-only access ([hooks](https://tiptap.dev/docs/hocuspocus/server/hooks)). **[source]** A browser WebSocket cannot set an `Authorization` header, so the Solid token and proof have to travel in that token string. **[inference]**

The Solid side:

- [Solid-OIDC](https://solidproject.org/TR/oidc) requires the verifier to read the WebID profile and accept the token only if its issuer is listed there with `solid:oidcIssuer`. **[source]**
- [`@solid/access-token-verifier`](https://github.com/solid/access-token-verifier) (MIT, version 2.1.2 on npm) does this check for DPoP-bound tokens. It caches proof identifiers against replay and accepts proofs up to 60 seconds old. **[source]**
- This plugin already creates DPoP keys and proofs with WebCrypto (`src/solid.ts`), so the client side is small. **[source]**
- Community Solid Server's access tokens last 3600 seconds ([provider-factory.json](https://github.com/CommunitySolidServer/CommunitySolidServer/blob/main/config/identity/handler/base/provider-factory.json)). Removing someone from an access list takes effect only at the server's next recheck, so the recheck interval should be minutes, not the token lifetime. **[source for the number, inference for the rest]**
- Checking access by forwarding a client-made `HEAD` proof and reading `WAC-Allow` is this document's own design; it worked locally **[measured]**, and because the pod verifies the token, the live server needs no verifier of its own. It works only on pods using WAC (the other Solid access scheme, ACP, sends no such header). The server must also accept note addresses only from pod servers you list, or a stranger could point it at their own pod or an internal address.

## 3. Can the pod itself carry the live session?

**What Community Solid Server announces**, read from its source:

- A change to an existing file emits an `Update` for that file only. Creating or deleting a child emits `Add` or `Remove` on the immediate parent container. Editing a child's content tells the container nothing, and nothing is recursive ([DataAccessorBasedStore.ts](https://github.com/CommunitySolidServer/CommunitySolidServer/blob/main/src/storage/DataAccessorBasedStore.ts), `writeData`, `deleteResource`, `addContainerActivity`). **[source]**
- The `rate` feature is a minimum interval a subscriber asks for. Events that arrive too soon are **dropped**, not delayed or combined ([ListeningActivityHandler.ts](https://github.com/CommunitySolidServer/CommunitySolidServer/blob/main/src/server/notifications/ListeningActivityHandler.ts)). A subscriber that sets it can miss the last edit. **[source, second sentence inference]** I found no request rate limit in its source or default configuration.
- A notification says that something changed and gives a state value; the content has to be fetched separately ([generator source](https://github.com/CommunitySolidServer/CommunitySolidServer/blob/main/src/server/notifications/generate/AddRemoveNotificationGenerator.ts)). The [Notifications Protocol](https://solidproject.org/TR/notifications-protocol) says nothing about delivery guarantees or ordering. **[source]**

**Carrying CRDT updates through the pod** would mean one `PUT` per burst of typing, a notification, then a listing and a `GET` by every other client, with cursors having nowhere to go except more files. **[inference]** A notification took about 40 ms and a 5 KB save about 23 ms on one machine **[measured]**, before any network delay. It is fine for merging every few seconds and poor for watching someone type.

**Projects:**

- [jeswr/y-solid](https://github.com/jeswr/y-solid) (MIT, updated 2026-10) stores Yjs updates in a pod as an append-only log of binary files. Its README says live sync between clients is not built. Useful as a reference, not a live channel. **[source]**
- [JonnysCode/y-solid](https://github.com/JonnysCode/y-solid) (GPL-3.0, last push 2023-07) calls itself experimental. **[source]**
- [m-ld](https://github.com/m-ld/m-ld-js) (MIT, last push 2024-08) is a CRDT engine for structured data. I found no maintained Solid and Markdown path and did not read further. **[source for licence and date]**
- [NextGraph](https://github.com/nextgraph-org/nextgraph-rs) (Apache-2.0 or MIT) calls itself alpha. It is its own platform with its own storage and protocol rather than a layer on an existing Solid pod. **[source for alpha and licence, inference for the rest]**

None of these is usable today for this purpose. **[inference]**

**The pod server's MCP connector** (`mcp-connector/` in [solid-css-overlay](https://github.com/nicolasdb/solid-css-overlay/tree/main/mcp-connector), read at `47d9f1f`, 2026-12-22) lets AI agents read, write and append pod files, each under its own WebID. It is request and answer, with no editing session and no subscription for clients, so it cannot carry typing. **[source]** It fits beside the live server: what an agent writes through it is an outside edit, which point 4 of the design merges into the session. **[inference]**

One gap has to close first. Its `solid_read_resource` returns the note's ETag, but `solid_write_resource` and `solid_append_resource` do not send it back as `If-Match` ([podClient.js](https://github.com/nicolasdb/solid-css-overlay/blob/main/mcp-connector/src/podClient.js), which says "last writer wins"). **[source]** An agent that reads a note, thinks for half a minute and writes the whole note back would therefore erase what people typed and the live server saved in between, and the live server would read the missing text as a deliberate deletion. **[inference]** The fix is an optional ETag on the write tool, sent as `If-Match`, and the same check with a retry inside append.

## 4. Merging outside edits, avoiding duplicates, known data loss

### How outside edits of the file are merged

The common method is to compute a diff between the CRDT text and the new file text and apply only the insertions and deletions, so that other people's concurrent edits survive.

- Team Relay uses diff-match-patch ([ytextDiff.ts](https://github.com/entire-vc/evc-team-relay-obsidian/blob/main/src/ytextDiff.ts)) and keeps a log of its own writes so that it does not mistake its autosave for an outside change ([externalDiskChange.ts](https://github.com/entire-vc/evc-team-relay-obsidian/blob/main/src/externalDiskChange.ts)).
- YAOS uses fast-diff ([diff.ts](https://github.com/kavinsood/yaos/blob/main/src/sync/diff.ts)).
- Relay keeps the last common version and does a three-way merge ([merge-hsm](https://github.com/No-Instructions/Relay/tree/main/src/merge-hsm), node-diff3).

**The important point [inference]:** a two-way diff (CRDT text against file) treats everything the file lacks as a deletion, including what a colleague typed a moment ago. The merge needs a base: diff the base against the file, then apply that change to the live text. This plugin already records a hash of the last synced bytes, and its local history keeps the bytes themselves when enabled, so a base is available. When there is no base, keep a conflict copy. Exactly one party (the server) should apply an outside pod write; if every client applies it, the text appears several times.

### Inserting the initial content only once

- A CRDT sees two clients inserting the same file as two different insertions and keeps both. The pitfall is reported in [y-codemirror.next #23](https://github.com/yjs/y-codemirror.next/issues/23).
- Peerdraft: the person who creates the share inserts the content ([sharedDocument.ts](https://github.com/peerdraft/obsidian-plugin/blob/main/src/sharedEntities/sharedDocument.ts)).
- Team Relay: clients claim the right to initialise through a shared map, with a 30 second expiry ([initContentClaim.ts](https://github.com/entire-vc/evc-team-relay-obsidian/blob/main/src/initContentClaim.ts)); its own comments call part of this a heuristic.
- Relay: inserts once at enrolment, then only CRDT operations ([MergeHSM.ts](https://github.com/No-Instructions/Relay/blob/main/src/merge-hsm/MergeHSM.ts)).
- Kurotsuki: never inserts if the server already knows the file ([sync-engine.ts](https://github.com/Kurotsuki-Studio/Kurotsuki-Sync/blob/main/src/sync-engine.ts)).
- Recommended here: only the server initialises, in `onLoadDocument`, and it persists the CRDT state.

### Reported data-loss and corruption bugs

A closed issue shows that the failure happened and was addressed, not that it cannot recur.

- Team Relay: two versions interleaved inside words and then synced to everyone ([#113](https://github.com/entire-vc/evc-team-relay-obsidian/issues/113)); an outside change never uploaded, so clients silently diverged ([#117](https://github.com/entire-vc/evc-team-relay-obsidian/issues/117)); rename plus edit producing stale conflict copies ([#115](https://github.com/entire-vc/evc-team-relay-obsidian/issues/115)). All closed 2026-11-23.
- Relay: conflict sides labelled the wrong way round, so a user could keep the text they meant to discard ([#134](https://github.com/No-Instructions/Relay/issues/134), open); a rename leading to a deleted note and broken links ([#136](https://github.com/No-Instructions/Relay/issues/136), open); Excalidraw files corrupted ([#105](https://github.com/No-Instructions/Relay/issues/105), open).
- YAOS: a note duplicated while typing when another plugin wrote to it ([#74](https://github.com/kavinsood/yaos/issues/74), closed); an attachment silently overwritten ([#75](https://github.com/kavinsood/yaos/issues/75), closed); a chunk appended again every few seconds ([#25](https://github.com/kavinsood/yaos/issues/25), closed).

## 5. Licences

This repository is MIT (`LICENSE`).

- Yjs, y-codemirror.next, Hocuspocus, the y-* providers, `@solid/access-token-verifier` and Community Solid Server are MIT. They can be bundled or depended on; their copyright notices must be kept.
- Apache-2.0 code (EVC Team Relay server, diff-match-patch) may be used by an MIT project; the copied parts stay under Apache-2.0 and keep their licence and notices.
- **GPL-3.0 code (Peerdraft, JonnysCode/y-solid) must not be copied into this plugin** unless the whole plugin moves to the GPL. AGPL-3.0 (mycel) is stricter still. Reading them for ideas is fine.

This is a reading of common licence terms, not legal advice. **[inference]**

## What the build has to get right

These follow from how this plugin works today (`src/sync.ts`, `src/main.ts`). **[inference from source]**

- A note in a live session changes on disk (Obsidian autosave) and on the pod (server write-back) at different moments. The current rule "changed on both, different bytes" would file conflict copies. Live notes need to be skipped, much like ignored paths, then have their state updated on leaving.
- The `solid-readonly` property that the plugin adds to notes must not reach the shared text.
- Obsidian has one editor extension list for all notes, so the CRDT binding must be attached per file and removed when the pane changes note.
- The server should write with `If-Match` so that it never overwrites a pod change it has not merged. Community Solid Server refused every stale save with `412`, also within one second **[measured]**.
- Offline edits merge cleanly if the client keeps its CRDT state on the device; otherwise they go through the three-way merge above.
- Traffic is not on one private network, so the server needs a public `wss://` address with a valid certificate.
- The server sees the text of every shared note. It is run by the same person who runs the pod, who can already read the pod's files.

## Not confirmed

- Nothing was run on Android or iOS. All mobile claims come from manifests and READMEs. None of the existing products was run.
- WebSocket behaviour on Android when Obsidian goes to the background.
- The admission check behind a reverse proxy, and against a pod other than a local one.
- Whether Community Solid Server can act as OIDC provider for any of the existing products.
- Speed over the internet, long sessions, large notes, and a live server restarted in the middle of a session.
- The live server's own handling of a refused save: no save happened to be refused in the collision run, so that branch never ran.
- Relay's current prices and how its 3-collaborator limit is enforced.
- Whether y-sweet is still maintained (no announcement found either way).
- Test coverage and security of the small plugins listed above; only their descriptions were read.
