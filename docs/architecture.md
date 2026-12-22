# Architecture

The SnakeDen server is called the den. It is one Bun process that reads from Komodo, TrueNAS and ntfy, keeps what it read in memory, and serves the PWA. This page explains how the pieces fit together and why.

## The path of a change on screen

1. A driver in `src/drivers` talks to one system and translates its replies into the types in `src/core/types.ts`. It reports them as a `DriverUpdate`.
2. The den merges the updates of all drivers into one `DenState`.
3. The browser holds one event stream open (`GET /api/events`). The first message carries the whole state. Later messages carry only the keys that changed, each one complete.
4. Screens in `src/features` read that state. They never fetch it themselves.

When a system stops answering, its driver reports the failed connection and nothing else. The last known values stay on screen with their age.

## The path of an action

1. A screen sends a `POST` request to its feature's API.
2. The API starts an operation through `den.operations`. An operation has a title, steps, a log of what happened and a result. Only one operation runs at a time per target.
3. The operation calls a method on a driver. The method resolves when the change is really done.
4. The operation is part of `DenState`, so every open browser follows it live. Finished operations stay in SQLite as history.

An operation that takes too long stays open and says so. It ends when the driver knows the result, because a change that was sent can't be called back, and a second one on top of it could do harm.

If the den restarts during an operation, it marks the operation as interrupted and does not resume it. It shows the real state again before anyone can retry.

## Folders

| Folder                 | What it holds                                                                 |
| ---------------------- | ----------------------------------------------------------------------------- |
| `src/main.ts`          | Reads the settings and starts the den                                         |
| `src/start.ts`         | Puts the parts of the den together                                            |
| `src/core`             | Types, settings, login, SQLite, state, operations. Knows no vendor.           |
| `src/drivers/<system>` | Everything that knows a vendor. `sample` is a pretend system for development. |
| `src/features/<name>`  | One feature: its API (`api.ts`), its screens and its tests                    |
| `src/web`              | The app shell, the shared components, the live state and the service worker   |
| `e2e`                  | Tests in a real browser, run against the sample system                        |

Features may import from `src/core` and `src/web`, never from each other or from a driver. Code moves to a shared folder when a second feature needs it.

## HTTP API

Every path except the login and the app shell needs a session. A failed request answers with `{ "problem": "..." }`, a sentence written for people.

| Request                                     | What it does                                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                           | Answers `{ "ok": true }` without a login                                                                       |
| `GET /api/session`                          | Answers `{ "loggedIn": true }` or `false`, without a login                                                     |
| `POST /api/login`                           | `{ password }`, starts a session                                                                               |
| `POST /api/logout`                          | Ends the session                                                                                               |
| `GET /api/events`                           | Streams `state` events with a `Partial<DenState>`                                                              |
| `POST /api/apps/action`                     | `{ id, action }`, answers with the `Operation`                                                                 |
| `GET /api/apps/logs?id=&lines=`             | Streams `lines` events with `LogLine[]`                                                                        |
| `POST /api/vms/action`                      | `{ id, action }`, answers with the `Operation`                                                                 |
| `POST /api/automations/run`                 | `{ id }`, answers with the `Operation`                                                                         |
| `POST /api/config/check`                    | `{ id }` of a config source, answers 204 when the check is done                                                |
| `POST /api/config/apply`                    | `{ id, commit }` of a config source and the id of the commit that the person saw, answers with the `Operation` |
| `GET /api/operations?before=&target=&kind=` | Older operations, newest first, as `{ operations, more }`. `before` is the id of the last one you have.        |

Both streams send a `heartbeat` event every 20 seconds. A browser that hears nothing for longer has lost the connection and should open a new one. The log stream finishes with an `end` event, or with a `problem` event that holds `{ problem }`. The browser must close it then, because it reconnects otherwise.

Ids travel in the body or the query because they contain a slash.

## Settings

The den reads its settings from environment variables. The machine list is a TOML file, described in [`machines.example.toml`](../machines.example.toml).

| Variable                                    | Meaning                                                                                                                                                  |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEN_URL`                                   | The address that people open, for example `https://den.example.com`. It must use HTTPS, except on `localhost`.                                           |
| `DEN_PASSWORD`                              | The login password, at least 12 characters                                                                                                               |
| `DEN_SESSION_KEY`                           | At least 32 random characters. Signs sessions.                                                                                                           |
| `DEN_DATA`                                  | The folder for the database and keys. Default `/data`.                                                                                                   |
| `PORT`                                      | The port to listen on. Default `4400`.                                                                                                                   |
| `DEN_MACHINES`                              | The machine list. Default `/config/machines.toml`.                                                                                                       |
| `KOMODO_URL`, `KOMODO_KEY`, `KOMODO_SECRET` | Komodo's address and an API key. With `http://`, anyone on the network between the den and Komodo can read the key, so use that only inside one machine. |
| `TRUENAS_KEY`                               | The API key for TrueNAS. With several TrueNAS machines, `TRUENAS_KEY_<MACHINE>` wins, for example `TRUENAS_KEY_HOME_SERVER`.                             |
| `NTFY_URL`, `NTFY_TOKEN`, `NTFY_TOPICS`     | The ntfy server, a read-only token and the topics to follow, separated by commas                                                                         |

`bun dev` needs none of them. It uses the sample system and the password `snakeden`, and listens only on `localhost`. `SAMPLE` chooses the pretend homelab: `homelab`, `calm` (no problems) or `empty` (a machine with nothing on it).

## Deploying a change

GitHub builds an image for every commit on `main` and names it after the commit. GitHub cannot reach a Komodo that is only on a private network, so your computer does the last step. Put `KOMODO_URL`, `KOMODO_KEY` and `KOMODO_SECRET` into the ignored file `.env`, then run:

```bash
bun run deploy
```

The command waits for the checks, writes the commit into the Komodo variable `SNAKEDEN_COMMIT` and deploys the stack `snakeden`. Its image must be `ghcr.io/juandelpueblo/snakeden:${SNAKEDEN_COMMIT}`. `bun run deploy COMMIT_ID` deploys an older commit.

## Security

- The session is a signed token in a cookie that page scripts cannot read. The browser sends it only to the host of `DEN_URL`, never to the names below it, because other apps could live there. A second den with the same `DEN_PASSWORD` and `DEN_SESSION_KEY` accepts the token itself, but the browser doesn't bring it there yet. Sharing the login will get its own setting.
- The den keeps no list of sessions. A session ends after 30 days without use, and at the latest 180 days after the login. To end all of them at once, change `DEN_PASSWORD` or `DEN_SESSION_KEY`. Logging out removes the cookie from that browser.
- Every request that changes something must come from the den's own origin. Other apps on the same domain count as strangers. Their pages can't open the den's streams either.
- The page may load code only from the den. Bun's development server cannot send that rule for the page, so test anything that loads from another address with `bun run build` and `bun start`.
- Text from logs, messages and alerts is always shown as text, never as HTML.
- Keys for Komodo and TrueNAS stay in the den. No reply to the browser contains them.

### Wrong passwords

After five wrong passwords, a client has to wait one second. Each further one doubles the wait, up to five minutes. The den counts per client, because a shared count would let a stranger lock everyone out.

Behind a reverse proxy, every connection comes from the proxy. The den then takes the last address in the `X-Forwarded-For` header, which is the one that the proxy added. Clients can make up every address before it. The den reads the header only when the connection comes from a private address. Two rules follow for the setup:

- Let only the reverse proxy reach the den's port. Anyone else in the private network could make up the header and guess without waiting.
- If a second proxy stands in front of the first, all of its visitors count as one client, unless the first proxy is set up to pass their addresses on as the last entry.

## The database

`DEN_DATA` holds `snakeden.sqlite`. SQLite spreads a live database over several files, so a copy taken while the den runs can be broken. The den therefore writes `backup/snakeden.sqlite` once a day, as one complete file. Point your backups at that file. To restore it, stop the den, delete the files in `DEN_DATA` whose names start with `snakeden.sqlite`, copy the backup to `snakeden.sqlite` and start the den.

To change the tables, add an entry to the end of `migrations` in `src/core/database.ts`.

## The image

`bun run build` writes the server and the app to `dist`, and `bun start` runs them with the settings above. The `Dockerfile` puts the same files into an image. Every commit on `main` gets one at `ghcr.io/juandelpueblo/snakeden`, tagged with the full commit id. There is no `latest` tag, so a server always runs a version that someone chose. [`compose.example.yaml`](../compose.example.yaml) shows how to run it.

## Fewer concepts than the tools underneath

Komodo and TrueNAS split things into many categories. SnakeDen merges them, and drivers do that work.

| In Komodo or TrueNAS           | In SnakeDen                |
| ------------------------------ | -------------------------- |
| Stacks, deployments and swarms | Apps                       |
| Repos and resource syncs       | Config changes             |
| Procedures and actions         | Automations                |
| Datasets                       | The space that an app uses |

The words on the left never appear in the interface.

## Decisions

- **One event stream instead of polling.** One stream keeps every screen and every device equal, and a phone only has to restore one connection.
- **Whole keys instead of patches.** The state of a homelab is small. Sending a complete list is simpler than patching, and a missed message cannot leave a wrong value behind.
- **No workflow engine.** Operations are ordinary functions that report their steps. Queues and resumable jobs would solve problems that a handful of machines do not have.
