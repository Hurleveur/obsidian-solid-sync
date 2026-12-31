# Live server

Lets several people type in one note at once while the note stays an ordinary Markdown file in a Solid pod. The server holds the shared session, loads the note once, and is the only one that writes it back. It runs beside the pod, as its own process with its own Solid account.

## Give it access

1. Create an account for the server on the identity provider, then make client credentials for its WebID (on Community Solid Server, the account page offers this).
2. Give that WebID Read and Write access to each folder whose notes may be edited live. With WAC, add this to the folder's `.acl`, keeping the owner's and the members' rules as they are:

   ```turtle
   <#live-server>
       a acl:Authorization;
       acl:agent <https://id.example.org/live/profile/card#me>;
       acl:accessTo <./>;
       acl:default <./>;
       acl:mode acl:Read, acl:Write.
   ```

A person joins a note only when the pod says that person may read it, and can type only when the pod says that person may write it. The server's own access decides nothing about people.

## Run it

Node 22 or newer.

```sh
npm ci --omit=dev
ISSUER=https://id.example.org CLIENT_ID=... CLIENT_SECRET_FILE=/run/secrets/live ALLOWED_PODS=https://pod.example.org/team/ DATA_DIR=/var/lib/live-server node server.js
```

Or build the container, which listens on port 8790 and keeps its state in `/data`:

```sh
docker build -t solid-live-server .
docker run -p 127.0.0.1:8790:8790 -v live-data:/data -e ISSUER=... -e CLIENT_ID=... -e CLIENT_SECRET=... -e ALLOWED_PODS=... solid-live-server
```

| Setting | Meaning | Default |
| --- | --- | --- |
| `ISSUER` | Identity provider of the server's account | required |
| `CLIENT_ID` | Client credentials id | required |
| `CLIENT_SECRET` or `CLIENT_SECRET_FILE` | Client credentials secret, or a file holding it | required |
| `ALLOWED_PODS` | URL prefixes, separated by spaces. A note outside them is refused before any request is made | required |
| `DATA_DIR` | Where unsaved state is kept | required |
| `HOST`, `PORT` | Where to listen | `127.0.0.1`, `8790` |
| `MAX_NOTE_BYTES` | Largest note that can be edited live | 1 MiB |
| `SAVE_DEBOUNCE_MS`, `SAVE_MAX_WAIT_MS` | A save follows a pause in typing, and at the latest this long after it starts | 2000, 10000 |
| `RETRY_MS` | First wait after a failed save | 1000 |
| `RECHECK_MS`, `RECHECK_ANSWER_MS` | How often each person's access is checked again, and how long their client has to answer | 300000, 60000 |
| `POLL_MS` | How often the pod is asked whether an open note changed, besides its notifications | 60000 |
| `VANISHED_MS` | How long a note counts as open after a client disappeared without leaving | 600000 |
| `IDLE_TIMEOUT_MS` | How long a silent connection is kept | 60000 |

## What it costs

Little. Measured on a laptop with 11 KB notes and everybody typing without a pause, against a pod server on the same machine (`node test/cost.js`):

| | Live server | Pod server beside it |
| --- | --- | --- |
| Nobody connected | 67 MB, 1% of a core | 341 MB, idle |
| 2 people in 1 note | 61 MB, 3% of a core | 224 MB, 6% of a core |
| 20 people in 10 notes | 78 MB, 24% of a core | 188 MB, 51% of a core |

The program and its dependencies take about 11 MB on disk, besides Node.

## Put it behind TLS

Clients send the server proofs that open their notes, so serve it over `https`/`wss` only. The proxy must pass websocket upgrades and the `x-solid-ticket` header. With Caddy this is enough:

```
live.example.org {
    reverse_proxy 127.0.0.1:8790
}
```

`GET /healthz` answers when the server is up. `GET /status?note=<url>` says whether a note is open or still has text the pod does not hold; it needs the same proof as joining, in `x-solid-ticket`.

## What to keep

`DATA_DIR` holds the text of notes that were edited live, including changes the pod has not accepted yet. Keep it on a disk that survives restarts and readable by the server only. Run one server per set of pods: two of them would overwrite each other's sessions.

A note larger than `MAX_NOTE_BYTES` after editing cannot be saved and stays reported as open until it is shortened.
