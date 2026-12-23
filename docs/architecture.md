# Architecture

The SnakeDen server is called the den. It is one Bun process that reads from Komodo, TrueNAS, ntfy and GitHub, keeps what it read in memory, and serves the PWA. This page explains how the pieces fit together and why.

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

If the den restarts during an operation, it marks the operation as interrupted and does not resume it. It shows the real state again before anyone can retry. The exception is a step that restarts the den itself, such as an update of SnakeDen. The driver marks it with `restartsDen`, and the den that starts next takes it as done.

## Folders

| Folder                 | What it holds                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| `src/main.ts`          | Reads the settings and starts the den                                                                |
| `src/start.ts`         | Puts the parts of the den together                                                                   |
| `src/core`             | Types, settings, login, SQLite, state, operations. Knows no vendor.                                  |
| `src/drivers/<system>` | Everything that knows a vendor. `sample` is a pretend system for development.                        |
| `src/zfs`              | How a ZFS pool becomes a `Pool`. TrueNAS and the helper share it.                                    |
| `src/helper`           | The program that runs on a machine that joined. See [Machines that join by themselves](machines.md). |
| `src/features/<name>`  | One feature: its API (`api.ts`), its screens and its tests                                           |
| `src/setup`            | What `setup.sh` starts. [How setup works](setup-internals.md) explains it.                           |
| `src/web`              | The app shell, the shared components, the live state and the service worker                          |
| `e2e`                  | Tests in a real browser, run against the sample system                                               |

Features may import from `src/core` and `src/web`, never from each other or from a driver. The one exception is the activity page, which shows the inbox of the notifications. The shell imports from the notifications too, for the settings page and the service worker. Code moves to a shared folder when a second feature needs it.

## HTTP API

Every path except the login and the app shell needs a session. A failed request answers with `{ "problem": "..." }`, a sentence written for people.

| Request                                                                                        | What it does                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                                                                              | Answers `{ "ok": true }` without a login                                                                                                                                                                                                                  |
| `GET /api/session`                                                                             | Answers `{ "loggedIn": true }` or `false`, without a login                                                                                                                                                                                                |
| `POST /api/login`                                                                              | `{ password }`, starts a session                                                                                                                                                                                                                          |
| `POST /api/logout`                                                                             | Ends the session                                                                                                                                                                                                                                          |
| `GET /api/events`                                                                              | Streams `state` events with a `Partial<DenState>`                                                                                                                                                                                                         |
| `POST /api/apps/action`                                                                        | `{ id, action, update?, otherChanges? }`, answers with the `Operation`. `update` is `{ id, commit }` of the new version that the person saw, and `otherChanges` the id of what else Git has for the app. The den refuses if either is another one by now. |
| `GET /api/apps/notes?id=&update=`                                                              | The release notes of a new version, as `{ notes }` in plain text                                                                                                                                                                                          |
| `GET /api/apps/settings?id=`                                                                   | The files in Git behind an app, as `{ files }` with a `SettingsFile` for each                                                                                                                                                                             |
| `POST /api/apps/settings`                                                                      | `{ id, files, otherChanges? }`, answers with the `Operation`. Each entry in `files` is `{ file, seen, text }`. `seen` is the `version` of the file that the person started from. The den refuses if Git has another one by now.                           |
| `GET /api/apps/logs?id=&lines=`                                                                | Streams `lines` events with `LogLine[]`                                                                                                                                                                                                                   |
| `POST /api/vms/action`                                                                         | `{ id, action }`, answers with the `Operation`                                                                                                                                                                                                            |
| `POST /api/automations/run`                                                                    | `{ id }`, answers with the `Operation`                                                                                                                                                                                                                    |
| `POST /api/config/check`                                                                       | `{ id }` of a config source, answers 204 when the check is done                                                                                                                                                                                           |
| `POST /api/config/apply`                                                                       | `{ id, commit, seen }`, answers with the `Operation`. `commit` is the id of the commit that the person saw. `seen` is the list of changes that the person agreed to, as `{ id, kind }`. The den refuses if the source holds another one by now.           |
| `POST /api/machines/invite`                                                                    | `{ name }` of a new machine or `{ id }` of one with `canGetHelper`, answers with an `Invitation`. Only this answer has the command.                                                                                                                       |
| `POST /api/machines/updates/check`                                                             | `{ id }`, answers 204 when the machine has looked for system updates                                                                                                                                                                                      |
| `POST /api/machines/updates/install`                                                           | `{ id, seen }`, answers with the `Operation`. `seen` is the id of the updates that the person saw. This and the next ones fail if the machine has something else by now.                                                                                  |
| `POST /api/machines/restart`                                                                   | `{ id, seen, apps }`, answers with the `Operation`. `seen` is the `bootId`, and `apps` the ids of the apps that the question named.                                                                                                                       |
| `POST /api/machines/go-back`                                                                   | `{ id, seen }`, answers with the `Operation`. `seen` is the id of the previous system.                                                                                                                                                                    |
| `POST /api/machines/disks/test`                                                                | `{ id, disk, length }` with `short` or `long`, answers 204 when the test has begun                                                                                                                                                                        |
| `POST /api/machines/update-helper`                                                             | `{ id }`, answers with the `Operation`                                                                                                                                                                                                                    |
| `POST /api/machines/remove`                                                                    | `{ id }`, answers with the `Operation`. Only for a machine that was added in the app. The den refuses while apps run there, unless the machine is offline.                                                                                                |
| `POST /api/profile`                                                                            | `{ name }`, saves the name that Home greets for every device. An empty one removes it                                                                                                                                                                     |
| `GET /api/operations?before=&target=&kind=&failed`                                             | Older operations, newest first, as `{ operations, more }`. `before` is the id of the last one you have.                                                                                                                                                   |
| `/api/install/…`, `/api/apps/undo`, `/api/apps/removal`, `/api/apps/remove`, `/api/apps/allow` | See [Installing apps](installing.md#requests)                                                                                                                                                                                                             |
| `/api/notifications` and below                                                                 | See [Notifications](#notifications)                                                                                                                                                                                                                       |

Both streams close when the session ends, and after a day at the latest, so that the login is checked again. Both send a `heartbeat` event every 20 seconds. A browser that hears nothing for longer has lost the connection and should open a new one. The log stream finishes with an `end` event, or with a `problem` event that holds `{ problem }`. The browser must close it then, because it reconnects otherwise.

Ids travel in the body or the query because they contain a slash.

## Settings

The den reads its settings from environment variables. The machine list is a TOML file, described in [`machines.example.toml`](../machines.example.toml).

| Variable                                    | Meaning                                                                                                                                                  |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEN_URL`                                   | The address that people open, for example `https://den.example.com`. It must use HTTPS, except on `localhost`.                                           |
| `DEN_PASSWORD`                              | The login password, at least 12 characters                                                                                                               |
| `DEN_SESSION_KEY`                           | At least 32 random characters. Signs sessions.                                                                                                           |
| `DEN_DATA`                                  | The folder for the database and keys. Default `/data`. With `SAMPLE`, the den uses the folder `sample` in it.                                            |
| `PORT`                                      | The port to listen on. Default `4400`.                                                                                                                   |
| `DEN_MACHINES`                              | The machine list. Default `/config/machines.toml`.                                                                                                       |
| `KOMODO_URL`, `KOMODO_KEY`, `KOMODO_SECRET` | Komodo's address and an API key. With `http://`, anyone on the network between the den and Komodo can read the key, so use that only inside one machine. |
| `TRUENAS_KEY`                               | The API key for TrueNAS. With several TrueNAS machines, `TRUENAS_KEY_<MACHINE>` wins, for example `TRUENAS_KEY_HOME_SERVER`.                             |
| `NTFY_URL`, `NTFY_TOKEN`, `NTFY_TOPICS`     | The ntfy server, a read-only token and the topics to follow, separated by commas                                                                         |
| `GITHUB_TOKEN`                              | A fine-grained token for the repository under `[github]` in the machine list. See [New versions from Git](#new-versions-from-git).                       |

Any of them can also stand in a file, one `NAME=value` on each line without quotes. `DEN_SECRETS` is the path of that file. A variable in the environment wins. Use this for secrets: Komodo shows the environment of a container, also what comes from an `env_file`, to everyone who may see the app there, but it doesn't show the content of a mounted file.

`bun dev` needs none of them. It uses the sample system and the password `snakeden`, and listens only on `localhost`. `SAMPLE` chooses the pretend homelab: `homelab`, `calm` (no problems) or `empty` (a machine with nothing on it).

## First start

[Set up SnakeDen](setup.md) installs SnakeDen, Komodo and Traefik on a Debian machine with one command. The steps below are the manual way. Use them if your machine or your reverse proxy is a different one. After setup, you only need steps 4 to 6, to add TrueNAS or ntfy. Write the settings from those steps into `/etc/snakeden/secrets/apps/snakeden.env`, and run setup again.

You need Komodo 2.3 or later, a reverse proxy with HTTPS, and a host name that belongs to SnakeDen alone.

1. In Komodo, open Settings, then Users, and create a service user named `snakeden`. To install and remove apps, press "Make Admin" on its page, because Komodo lets only admins store passwords. Komodo accepts that only from its first administrator. Whoever has the key of this user, or gets into SnakeDen, then controls everything in Komodo and every machine that it manages. Without installs, it does not need to be an admin. Taking back an update then works only if the data of the app stays as it is and its machine still has the old version.
2. Skip this step for an admin. Otherwise, on the page of that user, set "Base Permissions on Resource Types" to Execute for Server, Stack, Deployment, Swarm, Procedure, Action, Repo and ResourceSync. Also give it the specific permissions Inspect and Logs for Server, Stack and Deployment, and Processes for Server. Without Inspect, apps have only their names from Komodo, no icons or links, and SnakeDen does not offer to stop them. It then also takes a part that ended without an error for a finished job, and shows the app as running. To [add machines in SnakeDen](machines.md#what-komodo-needs-for-this), also turn on "Create Server Permission".
3. Create an API key on the same page. Komodo shows the secret once. These are `KOMODO_KEY` and `KOMODO_SECRET`.
4. For each TrueNAS machine, create a user named `snakeden` in TrueNAS and an API key for it. The roles Readonly Admin and VM Write are enough to show everything and to control VMs. To install, undo and remove apps there, also add Dataset Write, Dataset Delete, Snapshot Write and Snapshot Delete. TrueNAS can't limit these four to the folder of the apps: whoever has the key can delete any dataset or snapshot on the machine and export the keys of encrypted ones. This is `TRUENAS_KEY`.
5. If TrueNAS uses its own certificate, read the fingerprint for `certificate_sha256` on a computer in the same network:

   ```bash
   openssl s_client -connect nas.example.com:443 </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256
   ```

6. In ntfy, create a user that can only read, and a token for it. This is `NTFY_TOKEN`. The user needs access to every topic in `NTFY_TOPICS`, because ntfy refuses all of them otherwise.
7. Copy [`compose.example.yaml`](../compose.example.yaml) and [`machines.example.toml`](../machines.example.toml) into your private repo, and fill them in. `komodo_server` is the name of the server in Komodo.
8. Deploy it as a stack named `snakeden` in Komodo, and look at its log. If a setting is wrong, SnakeDen stops and lists every mistake there.
9. Open the address, log in, and look at Connections in Settings. It says for each system whether it answers, and what to do if it doesn't.

Keep these things in mind:

- Komodo 2.3 has no alert for an app that fails its own health check. SnakeDen then shows the app as unhealthy, but sends no notification. Komodo 2.4 has one.
- Machines that join with "Add machine" are in the database and not in `machines.toml`. [Machines that join by themselves](machines.md) explains them.
- Komodo 2.3 reports nothing when the Docker of a machine doesn't answer. It says that the machine has no containers and that its apps are down. SnakeDen notices this because Docker always has networks, keeps the apps in an unknown state, and shows an alert. Komodo 2.4 reports the error itself.
- An update of an app in a swarm counts as done when the swarm has accepted it, because Komodo does not wait for the new version to start. The page of the app shows whether it runs.
- SnakeDen reads the machine list only when it starts. A deploy does not restart it when only `machines.toml` has changed, so restart the app after a change. With the stack that setup creates, every deploy restarts SnakeDen.
- The image runs as user 1000. If you choose another one with `user`, the volume at `/data` must belong to that user.
- "Apply changes" does what a resource sync does. It writes new config into Komodo, but Komodo starts an app again with it only if the app has `deploy = true` in the sync file. Without that, the app keeps its old config until someone updates it.
- If Komodo or ntfy have a certificate from an authority of your own, mount the certificate of that authority and set `NODE_EXTRA_CA_CERTS` to its path.

## Deploying a change

GitHub builds an image for every commit on `main` and names it after the commit. GitHub cannot reach a Komodo that is only on a private network, so your computer does the last step.

Prepare this once:

1. In the Compose file of SnakeDen, set the image to `ghcr.io/juandelpueblo/snakeden:${SNAKEDEN_COMMIT}`.
2. In Komodo, add this line to the Environment of the stack `snakeden`. Komodo doesn't give its variables to a stack that doesn't name them. The values that start with `$` in the Compose file must be in the Environment too. As soon as it has a line, Komodo no longer uses a file named `.env` next to the Compose file.

   ```
   SNAKEDEN_COMMIT=[[SNAKEDEN_COMMIT]]
   ```

3. In Komodo, create an API key for your own account, which must be an admin. Komodo lets only admins change variables, so the key of the service user from "First start" works here only if you made that user an admin. Use a key of your own in any case, so that you can delete either one without the other.
4. On your computer, put `KOMODO_URL` and the new `KOMODO_KEY` and `KOMODO_SECRET` into the ignored file `.env` in this repository. `bun dev` still shows the sample system, unless `DEN_URL` is set too.

Then run this for each deploy:

```bash
bun run deploy
```

The command waits for the checks, writes the commit into the Komodo variable `SNAKEDEN_COMMIT`, deploys the stack and waits until SnakeDen is healthy. If that fails, it writes the previous commit back into the variable and tells you how to run it again. It doesn't start it by itself, because the new version may have changed the database. `bun run deploy COMMIT_ID` deploys an older commit.

## Security

- The session is a signed token in a cookie that page scripts cannot read. The browser sends it only to the host of `DEN_URL`, never to the names below it, because other apps could live there. A second den with the same `DEN_PASSWORD` and `DEN_SESSION_KEY` accepts the token itself, but the browser doesn't bring it there yet. Sharing the login will get its own setting.
- The den keeps no list of sessions. A session ends after 30 days without use, and at the latest 180 days after the login. To end all of them at once, change `DEN_PASSWORD` or `DEN_SESSION_KEY`. Logging out removes the cookie from that browser. Only the answer of `/api/events` renews a session, because a slow answer could arrive after a log-out and bring the cookie back.
- A device that gets notifications keeps getting them after such a change, because it needs no session for that. If you lost a device or somebody else knew the password, also remove the devices that you don't trust under Notifications in Settings.
- Every request that changes something must come from the den's own origin. Other apps on the same domain count as strangers. Their pages can't open the den's streams either.
- The page may load code only from the den. Bun's development server cannot send that rule for the page, so test anything that loads from another address with `bun run build` and `bun start`.
- Text from logs, messages and alerts is always shown as text, never as HTML.
- Keys for Komodo and TrueNAS stay in the den. No reply to the browser contains them.
- Config changes hide values that can be a password or key if only Komodo has them: every line of an environment, and settings with a name such as `webhook_secret`. The page shows `[hidden]` in their place. What Git has is shown as it is, except for a variable that is marked as secret in Git or in Komodo. The reason why an update failed leaves out the values that Docker Compose repeats from an environment.

### Wrong passwords

After five wrong passwords, a client has to wait one second. Each further one doubles the wait, up to five minutes. The den counts per client, because a shared count would let a stranger lock everyone out. With IPv6, a whole /48 network counts as one client. One person easily gets that much, and could otherwise use a new address for every guess.

Behind a reverse proxy, every connection comes from the proxy. The den then takes the last address in the `X-Forwarded-For` header, which is the one that the proxy added. Clients can make up every address before it. The den reads the header only when the connection comes from a private address. Three rules follow for the setup:

- The reverse proxy must send `X-Forwarded-For`. Otherwise all browsers and all machines that connect count as one client.
- Let only the reverse proxy reach the den's port. Anyone else in the private network could make up the header and guess without waiting.
- If a second proxy stands in front of the first, all of its visitors count as one client, unless the first proxy is set up to pass their addresses on as the last entry.

## New versions from Git

This part is optional. It needs a repository on GitHub that holds the Compose files of the apps with exact image versions, stacks in Komodo that read those files, and [Renovate](https://docs.renovatebot.com) or a similar bot. The bot opens one pull request for each new version. The den shows it at the app, and "Update app" accepts it. Without `[github]` in the machine list, "Update app" does what Komodo's own update does.

### Setup

1. Install the [Renovate app](https://github.com/apps/renovate) for the repository. Its defaults fit: one pull request per image, and major versions apart from the others. Leave `automerge` off. Do not group updates of several apps, because the den accepts only what changes a single app.
2. On GitHub, open Settings, Developer settings, Fine-grained tokens, and create a token for this one repository with these permissions:

   | Repository permission | Access         | What it is for                                        |
   | --------------------- | -------------- | ----------------------------------------------------- |
   | Contents              | Read and write | Reading and changing the Compose files, and the merge |
   | Pull requests         | Read           | Finding new versions                                  |
   | Commit statuses       | Read           | Checks of Renovate and other services                 |
   | Actions               | Read           | Checks that run as workflows in GitHub                |

   GitHub adds Metadata (read) by itself. This is `GITHUB_TOKEN`. A token ends on the date that you choose, and Connections in Settings then says so.

3. Add `[github]` to the machine list, as in [`machines.example.toml`](../machines.example.toml). If Renovate runs under another account than `renovate[bot]`, set `bot` to its name.
4. In Komodo, each stack must take its files from this repository, either directly or through a linked repo, and must not be fixed to a commit. `poll_for_updates` and webhooks are not needed. The user from "First start" has all the rights that this needs.

### Which app a version belongs to

A pull request is text from outside, so its title and its description decide nothing. The Komodo driver reports the Compose files of each app, made from `run_directory` and `file_paths`. The GitHub driver reports the files that a pull request changes. `LiveState` joins the two, so neither driver knows the other. The versions on screen come from the files too. Only the release notes come from the description, and they are shown as text.

A pull request can be accepted when all of this is true. Otherwise the den says what is in the way, or ignores it if it isn't from the bot or changes no image.

- The configured bot opened it, from a branch in the repository itself.
- Every file that it changes belongs to one app, and to no other.
- It changes only the versions of images in them. The den compares the lines and also the parsed YAML, because each can be fooled alone.
- No commit status and no workflow run has failed or is still running, and GitHub calls its `mergeable_state` clean. A fine-grained token can't read check runs, so `mergeable_state` stands in for the checks of GitHub Apps. A commit without any checks has passed once it is two minutes old, because its checks may not have begun before that.
- It has no conflict and is not a draft.

A version that can't be accepted stays on the page of the app with its reason. When there is no other one, "Update app" does what Komodo's own update does, and its question says so.

A version counts as major when the first number in its tag changes.

### What an update does

1. The browser sends the id and the head commit of the version that the person saw.
2. The Komodo driver makes sure that Komodo answers and that the app may be updated and still uses these files. It also refuses if Komodo can't read the files in Git, or if Git has other changes for the app that the person didn't see. Nothing has been changed until here. An app that offers no update, such as Komodo itself, stops here.
3. The GitHub driver reads the pull request again, checks everything above, and merges it. It passes the head commit to GitHub, which refuses if the branch has moved.
4. The Komodo driver asks Komodo to look at Git until it sees the new images. It compares images and not the id of the commit, because another commit can follow at once. If Git got anything besides the new version since step 2, the update stops here.
5. Komodo downloads and starts the new version. The driver then compares the image of the containers, and waits until every health check passes.

### Other changes in Git

Komodo always deploys the newest commit, so an update also installs whatever else has changed in the files of the app since its last deploy. The page of the app and the question before the update say so. The Komodo driver finds these changes by comparing the files that Komodo noted at the last deploy with those that it found in Git. The den makes it look at Git after each look at the proposed versions, for the apps that have one. When Komodo doesn't know both sides, the den says nothing.

An app is started with a deploy when it has no containers left, or one that has never run, as a failed start leaves it. "Start app" then installs these changes too. It asks first, and the den refuses a start from a browser that didn't know of them. All other apps start as they were.

A version that the den accepted itself isn't another change. The page of the app shows it as unfinished, and the settings page says that saving installs it too.

### When it stops in the middle

After step 3, Git has the version and the app doesn't run it. The den writes the version to the table `accepted_updates` before it asks for the merge, so it knows this also after a lost answer or a restart. The app then says that Git has the version, and "Update app" continues with step 4 without a second merge. The entry ends when the update is done. It also ends when the app turns out to run the version, or when Git has another one by then.

If the new version runs but isn't healthy, the update fails and says so. The entry is gone then, because the version did arrive.

An update of SnakeDen itself ends the den in step 5. The next den takes the update as done, because it was started again. It does not know which version it is. So if the power fails in this step, or if you go back to the older version with the database from before the update, the history says that the update worked although the older version runs.

### Limits

- The den looks at GitHub every five minutes, and every two minutes while a check is running.
- A pull request that someone merges on GitHub disappears from the den. "Update app" then fetches the new version as before, but nothing says that it is waiting.
- What someone pushes while Komodo already downloads the new version is deployed without being shown. The den compares only the Compose files of an app and the additional files that Komodo knows of, and only for an app with a proposed version.
- The den doesn't follow `extends` and `include`. A proposal that changes only an included file is ignored, and one for a file that other apps include doesn't name them.
- "Major" looks only at the first number of a tag, so `pg16-v1.0` after `pg16-v0.3` doesn't count as major.

### Rejected alternatives

- **Letting Komodo deploy on every push.** It needs a webhook, which GitHub can't deliver to a private network. Nobody would see the steps, or a failure.
- **Writing the new version to Git without a bot.** The den would have to compare the tags of every registry. Renovate does that well, and finds the release notes.
- **Reading the checks from the check runs.** Only GitHub Apps and classic tokens can read them, and a classic token has access to every repository.

## Changing settings in Git

"Change settings" on the page of an app opens its Compose files. It needs the same setup as [New versions from Git](#new-versions-from-git), without the bot. The page exists only for apps whose files come from the configured repository, and not for an app that runs Komodo or its Periphery, because nothing could start that again. A file that several apps use can be seen but not changed, because the other apps would not start again with it.

The commits go to the branch that the app is deployed from. They carry the name of the owner of the token and a message such as "Change the settings of Jellyfin". If a rule protects that branch, allow the owner of the token to pass it. Otherwise GitHub refuses, and the den says so.

### The form and the text

`compose-form.ts` turns the environment, the volumes and the ports of each service into rows. It never writes the whole file anew. It looks up where a value stands in the text and replaces only those characters, so comments, order, quotes and line breaks stay. Then it reads the result again. If anything differs besides the wanted rows, the form refuses the change. This needs the position of every value, which Bun's own YAML parser doesn't tell, so the den uses the package `yaml`.

The form leaves alone what it can't change safely: anchors, aliases, merge keys, `extends`, tags, texts of several lines, and volumes that Docker manages. The page says so and offers the whole file as text. The form and the text are two views of the same draft.

A value such as `${NAME}` is stored outside Git, and the form shows only its name. The form shows `${NAME:-value}` as text, because that value is in the file. A dollar sign that someone types becomes `$$`, as Compose wants it. Someone who types a value into a setting with a name like `DB_PASSWORD` or `API_KEY` learns before saving that anyone with access to Git could read it.

`compose-check.ts` finds what Compose or Docker would refuse, with its line. The browser runs it while someone types, and the den runs it again before it saves. A mistake that the file in Git has already doesn't count, because the app runs with it. `COMPOSE_TEST=1 bun test src/features/apps/compose-check.test.ts` compares the check with the installed Docker Compose.

### What saving does

Saving is one operation. It takes the same path as [an accepted version](#what-an-update-does), with these differences:

1. The den compares each file in Git with the one that the person started from. If somebody else has changed it, nothing is saved. The page keeps what was typed and can put changed rows on top of the new file. A text stays whole, and so does the form when it can't tell the changed rows apart. The page then warns that this undoes the changes in Git.
2. Each file is a commit of its own through GitHub's contents API, which gets the id of the old content and refuses if the file has another one. If only some of the files get through, the operation fails and names them.
3. The Komodo driver waits until Komodo sees the commit, or one that builds on it. It can't compare the files alone, because Komodo hides the secrets that it knows from a user who can't write.
4. Komodo starts the app again without a download, unless the change names another image. A download could bring a newer version under the same tag.
5. The driver checks that Komodo started the app from a commit with the settings, and that the app is healthy.

Komodo's Core and each Periphery have their own copy of the repository, and neither fetches again within five seconds. If the app was deployed just before, Periphery can start it from the older copy. The driver then waits six seconds and repeats steps 3 to 5 once, for a new version too.

An app that is stopped can get new settings too, and starts with them. They may be just what it needs.

### Settings that Git has and the app doesn't use

If step 3 or 4 fails, or if Komodo started the app from an older commit, the settings stay in the table `accepted_updates` as an `AppUpdate` with `settings`. The page of the app then says that it isn't using its new settings yet, and "Use new settings" continues without another commit. This also works after a restart of the den. The entry ends when the app was started from another commit than before the change, whoever did that, because Komodo always deploys the newest one. A start that had begun before the change can end after it, so the den asks GitHub how the two commits relate, and the entry stays if the app got the older one. The entry also ends when Git doesn't have the settings anymore: every file is again what it was before, someone replaced the history of the branch, or the files name another image than the settings did. The den looks for that with each look at GitHub, and before it uses the settings. An app that starts with the settings and isn't healthy has them, so the operation fails but nothing waits. Correct the settings and save again.

A start that failed can leave an app with a container that has never run. "Start app" then deploys the app from Git, because that container can have settings that Git no longer has.

The table holds only Git's ids of the files and never their content. Neither the history nor the log says what was changed.

Saved settings aren't ["other changes"](#other-changes-in-git). The den recognises them by the id of the content of each file. If Komodo hides a secret in the file, that id differs, and the page then also mentions other changes. Everything else works the same.

### Limits

- The list of keys that a service can have is from Docker Compose 5. The check refuses a newer one, unless the file has it already.
- Komodo 2.3 can't start an app again without looking for a download. If the tag of an image can move, such as `latest`, new settings can also bring a newer version there. To avoid that, turn off `auto_pull` for the stack in Komodo, or name exact versions.
- The form shows only the environment, volumes and ports. It names an `env_file` but can't open it.
- Whoever takes a folder out or names another one has to move the files. The page says that they aren't moved.
- When a service is removed in the text, whether its container goes away depends on Komodo.

### Rejected alternatives

- **Writing the settings into Komodo.** Git would no longer say what runs, and the next deploy from Git would take them back.
- **Writing the parsed file back as YAML.** Every library changes spaces, quotes or line breaks somewhere, and nobody could read the difference in Git.
- **One commit for several files.** It needs three more requests to GitHub's Git database. Almost every app has a single file.

## Installing, undoing and removing apps

This builds on the two parts above and has [a page of its own](installing.md). [Writing a template](templates.md) explains how to add an app to the catalog.

## Notifications

The den collects news in an inbox and sends it to the browsers that asked for it, also when the app is closed. The code is in `src/features/notifications`. The types that the browser needs are in its `shared.ts`.

### What becomes a notification

| Source         | What it reports                                                         |
| -------------- | ----------------------------------------------------------------------- |
| `critical`     | Critical alerts from any system                                         |
| `alerts`       | All other alerts                                                        |
| `machines`     | Machines that go offline or return, and connections that fail or return |
| `operations`   | Changes that failed, took two minutes or more, or are stuck             |
| `automations`  | Automations that failed when nobody started them in SnakeDen            |
| `topic:<name>` | Every message on that topic                                             |

Every event has a key. News with the same key changes the entry in the inbox and replaces the notification on the device. The inbox keeps 2000 entries, and all problems that still exist.

`watcher.ts` compares the live state with the inbox every five seconds. These rules keep it quiet:

- A machine or a connection must be gone for three minutes. It then gives one notification, and one when it is back.
- A problem that comes and goes for 15 minutes, and is never away for three minutes in a row, counts too. Otherwise a machine that keeps restarting would stay unmentioned, and hide every alert on it.
- A problem that comes back within half an hour of its end is over only after it has been away for ten minutes. So something that goes back and forth gives two notifications and then stays open. The drivers give a problem the same id each time for this.
- While a machine is offline, and for three minutes after it returns, nothing else on it counts: no alert, no connection, and no end of an alert.
- An alert must last 30 seconds before it is news, and must be gone for 30 seconds before it is over. An alert that gets worse is news again. A new text alone is not.
- An alert that one system can't reach a machine must last three minutes, like an outage. It counts only while another system still reaches the machine.
- An alert that someone dismisses in TrueNAS is over here too. When the same backup fails again later, it counts again until a run succeeds.
- A system that does not answer cannot end its alerts. Neither can one whose alerts could not be read since the den started.
- A resolved problem is marked as read, and its notification changes without a sound. Only the return of a machine makes one.
- A change that fails within 30 seconds goes only to the inbox, because whoever started it has seen it fail.
- A change that takes longer than its time limit gives one notification. Its end replaces that one, however old the change is by then.
- While an app is being changed, and for three minutes after that, no alert about it counts. If the change failed, an alert that began by then goes only to the inbox, because it has the same cause. Its end does too.
- An automation gives one notification for each failed run. Failures from before the last 24 hours are left out, so the first start of the den doesn't repeat old ones. A run that was started in SnakeDen is reported as a change instead.
- When the clock jumps, everything starts to last anew. A new time neither makes an outage look long nor hides one.

The inbox is on disk, so a restart repeats nothing. TrueNAS does not tell since when a backup is stuck or when an alert was dismissed, so its driver keeps both in the `preferences` table.

A full disk stops the inbox and the queue. When the den can't save news because of that, it sends "SnakeDen's disk is full" to every device without them, and sets `diskIsFull` in the live state, which shows it on Home. News that comes in meanwhile is saved and sent once there is space again, if it is still true then. A device that heard about the full disk also hears when it has been over for 30 seconds. All of this counts as `critical`.

### Messages from ntfy

`src/drivers/ntfy` follows all topics through one connection. It stores the id of every message in the same transaction that changes the inbox. After an interruption it continues from a message that is a minute older than the newest one, and skips what it knows. Continuing from the newest would miss some delayed messages, because ntfy sends those a few seconds after the time that they carry.

Messages from before the den first followed a topic are marked as read and not sent to devices.

Priority 5 is critical, 4 is a warning, and 1 and 2 make no sound. When someone clears a message, its entry is marked as read. When someone deletes it, its entry disappears. A notification that is already on a device stays there, because closing it needs a push that shows nothing, and browsers withdraw the permission from sites that send those. Action buttons of the type `view` become links. The other types are left out, because they make the browser send requests to other systems.

The emoji short codes come from [gemoji](https://github.com/github/gemoji) (MIT licence, Copyright (c) 2019 GitHub, Inc.), as in ntfy.

### Sending to devices

The first start writes a key pair to `vapid.json` in `DEN_DATA`. Every subscription is tied to that pair, so include the file in your backups. A second den can use the same pair: copy the file to its `DEN_DATA` before its first start.

Messages wait in a queue on disk. The den keeps trying for one day, or for three days if the message is critical. A message says what its entry says at the moment of sending, and is dropped if someone has read the entry or switched off its source in the meantime. Each device has its own turn, so a push service that does not answer delays no other device. When the push service answers that a subscription has ended, the den sends nothing more to that device. It stays in the list, or its owner would never learn that it hears nothing, until someone removes it or turns notifications on again there.

The den sends requests to an address that a browser names. So that nobody can point it at the home network, `endpoint.ts` allows only the push services of Google, Mozilla, Microsoft and Apple. If a browser moves to a new one, add it there.

### Requests

| Request                                         | What it does                                                                                  |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET /api/notifications?source=&unread&before=` | A `NotificationPage` with up to 50 entries. Pass its `next` as `before` to get the next page. |
| `GET /api/notifications/one?id=`                | One `Notification`                                                                            |
| `POST /api/notifications/read`                  | `{ ids }`, marks entries as read                                                              |
| `POST /api/notifications/read-all`              | `{ source? }`, marks all entries as read, or those of one source                              |
| `GET /api/notifications/sources`                | Every `NotificationSource`                                                                    |
| `POST /api/notifications/sources`               | `{ id, push }`, answers with every `NotificationSource`                                       |
| `GET /api/notifications/key`                    | `{ key }`, the `applicationServerKey` for the browser                                         |
| `GET /api/notifications/devices`                | Every `PushDevice`                                                                            |
| `POST /api/notifications/devices`               | A `NewDevice`, adds or refreshes it and answers with the `PushDevice`                         |
| `POST /api/notifications/devices/change`        | `{ id, name?, push? }`, answers with the `PushDevice`                                         |
| `POST /api/notifications/devices/remove`        | `{ id }`                                                                                      |
| `POST /api/notifications/devices/test`          | `{ id }`, sends a test message now and fails if it can't                                      |

Requests without an answer return status 204.

The live state has `notifications: { unread, revision, diskIsFull? }`. `unread` is for the badge. `revision` grows with every change to the inbox, so a screen that shows the inbox asks for its page again when it changes.

A browser finds itself in the list of devices with `deviceId(subscription.endpoint)`. If it has a subscription but is not in the list, someone removed it from another device, so its notifications are off. It also remembers its last id, because a browser can forget a subscription that has ended.

A browser can replace its subscription by itself. The service worker then tells the den which device the new one continues. Some browsers do not say which subscription they replaced, so the page keeps the id in a cache where the service worker finds it. The den refuses if the device was removed from the list. Only a person can add it again.

### In the service worker

`src/web/service-worker.ts` calls `listenForPush()` from `push-worker.ts` while it starts. A tap opens the address that the sender chose, or `/notifications/<id>`. It uses a window that is already open, or opens a new one. This also works without the den, because the app itself is on the device. The icons are `/icons/icon-192.png` and `/icons/badge-96.png`.

## The database

`DEN_DATA` holds `snakeden.sqlite`. SQLite spreads a live database over several files, so a copy taken while the den runs can be broken. The den therefore writes `backup/snakeden.sqlite` once a day, as one complete file. Point your backups at that file, at `vapid.json` and at [`helper-key.json`](machines.md#a-lost-key-of-the-den). To restore it, stop the den, delete the files in `DEN_DATA` whose names start with `snakeden.sqlite`, copy the backup to `snakeden.sqlite`, give the copy to the user of the den with `chown 1000:1000 snakeden.sqlite`, and start the den. A `vapid.json` that you copy needs the same owner.

If `snakeden.sqlite` is missing or empty when the den starts, it copies the backup by itself and says so in its log. A new database would soon replace the last good backup. To begin with an empty database, delete the folder `backup` too.

The den also starts and changes apps while the disk is full. If SQLite then has no space for the file through which programs share a database, the den opens the database for itself alone, and other programs can't read it until the next start. An operation that couldn't be saved is saved again every ten seconds. Only a new version that changes the tables needs space to start.

When a new version changes the tables, it first writes `backup/snakeden-before-update.sqlite`. That file stays until another version changes the tables again. An older version of SnakeDen refuses a database that a newer one has changed. To go back to it:

1. Stop the den.
2. Delete the files in `DEN_DATA` whose names start with `snakeden.sqlite`.
3. Copy `backup/snakeden-before-update.sqlite` to `snakeden.sqlite`.
4. Give the copy to the user of the den: `chown 1000:1000 snakeden.sqlite`. Otherwise it belongs to root, and the den can't start.
5. Deploy the older version with `bun run deploy COMMIT_ID`.

The history and the notifications from after the update are lost. The daily backup may already have the new tables, so it does not help here.

To change the tables, add an entry to the end of `migrations` in `src/core/database.ts`.

## The image

`bun run build` writes the server and the app to `dist`, and `bun start` runs them with the settings above. The `Dockerfile` puts the same files into an image. The build also collects the licences of the packages that it used in `dist/licenses.txt`, because most of them must be in every copy. If you copy code or data from elsewhere into the sources, add its licence in `scripts/licenses.ts`. Every commit on `main` gets one at `ghcr.io/juandelpueblo/snakeden`, tagged with the full commit id. A second image with the tag `COMMIT_ID-setup` also contains the tools for [setup](setup-internals.md), and only `setup.sh` uses it. There is no `latest` tag, so a server always runs a version that someone chose. [`compose.example.yaml`](../compose.example.yaml) shows how to run it. The file system can be read-only. Only the pinned connection to TrueNAS needs `/tmp`, for a private socket that exists for a moment.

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
