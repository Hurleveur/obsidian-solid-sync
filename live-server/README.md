# Live server

Lets several people type in one note at once while the note stays an ordinary Markdown file in a Solid pod. The server holds the shared session, loads the note once, and is the only one that writes it back. It runs beside the pod, as its own process with its own Solid account.

In short: give it an account on the pod server, start the container, put it behind HTTPS, then enter its address in Obsidian. You need Docker (or Node 22), a subdomain, and an account that controls the folder people will type in.

## Give it access

1. Create an account for the server on the identity provider. On Community Solid Server, open `/.account/`, register, create a pod so that the account gets a WebID, then select **Create token** under the credential tokens and pick that WebID. Keep the id and the secret: the secret is shown once.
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

Get the code, and write the settings in a file only you can read:

```sh
git clone https://github.com/Hurleveur/obsidian-solid-sync
cd obsidian-solid-sync/live-server
touch live.env && chmod 600 live.env
```

```sh
# live.env
ISSUER=https://id.example.org
CLIENT_ID=the id from the account page
CLIENT_SECRET=the secret from the account page
ALLOWED_PODS=https://pod.example.org/team/
```

Then build and start the container. It listens on port 8790, keeps its state in the `live-data` volume, and comes back after a reboot:

```sh
docker build -t solid-live-server .
docker run -d --name live --restart unless-stopped -p 127.0.0.1:8790:8790 -v live-data:/data --env-file live.env solid-live-server
curl http://127.0.0.1:8790/healthz    # {"ok":true}
```

The container must reach the pod at the same address people use, since notes are named by it.

Without Docker, on Node 22 or newer, set the same variables plus `DATA_DIR` and run it under whatever keeps your services up:

```sh
npm ci --omit=dev
node --env-file=live.env server.js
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

The program and its dependencies take about 11 MB on disk, besides Node. The container image is about 240 MB.

## Put it behind TLS

Clients send the server proofs that open their notes, so serve it over `https`/`wss` only. The proxy must pass websocket upgrades and the `x-solid-ticket` header. With Caddy this is enough:

```
live.example.org {
    reverse_proxy 127.0.0.1:8790
}
```

`GET /healthz` answers when the server is up. `GET /status?note=<url>` says whether a note is open or still has text the pod does not hold; it needs the same proof as joining, in `x-solid-ticket`.

## Connect Obsidian

Each person needs the Solid Pod Sync plugin in a version newer than 0.9.0, logged in and syncing the folder. In its settings they enter `https://live.example.org` as **Live typing server**. To check it, two people open the same note: the status bar says **Live** and each sees the other's cursor. Start with a test folder.

If it does not say **Live**, look at `docker logs live`. The usual causes are a folder missing from `ALLOWED_PODS`, no write access for the server's WebID, or a proxy that does not pass websockets.

## Update it

```sh
git pull
docker build -t solid-live-server .
docker rm -f live
```

Then run the `docker run` line again. People who are typing reconnect by themselves, and the volume keeps what was not saved yet.

## What to keep

`DATA_DIR` holds the text of notes that were edited live, including changes the pod has not accepted yet. Keep it on a disk that survives restarts and readable by the server only. Run one server per set of pods: two of them would overwrite each other's sessions.

A note larger than `MAX_NOTE_BYTES` after editing cannot be saved and stays reported as open until it is shortened.
