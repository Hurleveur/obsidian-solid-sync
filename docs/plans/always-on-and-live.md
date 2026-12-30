# Always-on sync and live typing

Two parts. The first keeps a synced vault up to date on a computer that is always on, with Obsidian closed, so an assistant reading the folder answers from today's notes. The second lets several people type in one note at once, with the pod keeping the lasting copy. The research behind the second is in `docs/research/live-co-editing.md`.

## Part 1: the runner

**Done 2026-12-30** (released as 0.9.0), and running on a real vault. Measured against the real pod: a new note reached the folder in 0.8 s, an edit without a log line in 0.6 s, a local edit reached the pod in 2.5 s; an idle subscription stays open for more than 8 minutes. Left for part 2: leaving alone a note that is open in a live session.

`headless.cjs`, a Node program built from this repo, runs the plugin's own sync engine on a vault folder. It is the same code, given a small stand-in for the parts of Obsidian it uses.

**One login, one record.** The runner uses the plugin's own `data.json` in that vault: login, pods, ignore rules, sync record, history. While it runs, it owns the `state`, `lastRun` and discovered pod fields, and the plugin owns the settings; each re-reads the file and replaces only its own fields when it saves, by writing beside and renaming. It says it is alive in `runner.json` beside `data.json`. A plugin that sees a fresh `runner.json` does not sync by itself: Sync now asks the runner instead. When the runner stops, the plugin takes over again.

**What makes it run.**

- A change in the folder: pushed about 2 seconds after the last write.
- A change on the pod: the runner subscribes to pod notifications (`WebSocketChannel2023`). A folder announces only notes created or deleted in it, never edits, and every edit needs a subscription on that one note. Watching every note would open hundreds of connections on the pod server, so it watches at most a set number (`--watch`, 60 by default), in this order: each pod's `_sync-log/` folder and the logs in it, then the most recently changed notes and the folders they are in. Every push from the plugin adds a line to that person's sync log, naming the note, so watching a handful of logs announces every teammate's edit wherever it is.
- A full check every 10 minutes, for what no subscription covers (an old note edited by an app that writes no log).

**Safety, for both the plugin and the runner.**

- A push says which version it replaces (`If-Match`), and a new note says it must not exist yet (`If-None-Match`). A note that changed on the pod in between is refused, and the next run handles both changes.
- A file whose time moved but whose content did not is not uploaded.
- `--dry-run` lists what a run would do and changes nothing, on either side.

**Done when:** against a local pod, a teammate's edit reaches the folder within seconds with Obsidian closed; a file written in the folder reaches the pod within seconds; the pod going away and coming back, a restart in the middle and two edits at once lose nothing; and on the real vault a dry run lists nothing unexpected before the first real one.

## Part 2: live typing

**Built and tested on a local pod, 2026-12-30.** Not yet used on a real pod or a phone. `src/live-typing.ts` decides which open notes join a session. `test/live-plugin.mjs` runs every case under "Done when" with the plugin as people install it.

**Known limit.** The live server writes no sync log, so a runner that is not watching a note directly learns of an edit typed live by others at its next full check, not within seconds.

`live-server/`, a small Hocuspocus server run beside the pod, with its own WebID, and `src/live.ts` in the plugin.

**The contract between them.**

- The document name is the note's URL on the pod. The text is `Y.Text` named `content`, holding the note's Markdown.
- The client's token is `{"token": <access token>, "dpop": <one-use proof for HEAD on the note>}` as JSON. The server sends that `HEAD` to the pod and reads `WAC-Allow`: write lets the person type, read only lets them watch, anything else is refused. It asks again while the session lasts, through a fresh ticket from the client.
- Only the server loads the note and saves it. It never overwrites a version it has not merged (`If-Match`), and merges outside edits into the session.
- `GET /status?note=<url>` with the same ticket in the `x-solid-ticket` header answers `{"open": true|false}`. A sync does not touch a note that is open.
- A client that leaves properly closes the note. One that vanishes keeps it "open" for 10 minutes. A client offline for more than 5 minutes leaves the session and goes back to ordinary sync. Without that gap, text typed offline could reach the note twice, once by the session and once by the file.
- When the live server cannot be reached, a sync holds changed notes for 10 minutes, then goes on as if there were no live server.

**Done when:** on a local pod, two real Obsidian windows type in one note, with a restart of the live server, a lost connection, an outside edit and the runner working on the same vault, and nothing is lost or doubled.

## Order

1. The runner, on a local pod, then on the real vault after a dry run.
2. The live server and its client, on a local pod (built alongside).
3. A phone, then the real team vault. This needs the pod's owner to host the live server and give it access.
