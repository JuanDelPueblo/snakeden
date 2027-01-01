# Architecture

SnakeDen runs homelab servers. It [looks after a machine with Debian](debian.md), runs the apps [next to another system](machines.md#next-to-another-system), or is the operating system itself. It has three parts:

- The system image, which a server can run. [A system image for machines](system-image.md) explains it.
- The agent, a program on each server that knows and changes it. [Machines](machines.md) explains it, and [How the agent runs apps](apps.md) the part for apps.
- The den, the server that the app talks to. It is one Bun process that hears from the agents, ntfy and GitHub, keeps what it heard in memory, and serves the PWA.

This page explains the den, how the pieces fit together, and why.

The system image isn't ready to be installed yet. On it and on Debian, the agent makes a machine what its `machine.toml` says, updates its system, runs its apps and VMs, and backs them up. The sample system shows all of it without a machine.

## The path of a change on screen

1. A driver in `src/drivers` talks to one system and translates its replies into the types in `src/core/types.ts`. It reports them as a `DriverUpdate`.
2. The den merges the updates of all drivers into one `DenState`.
3. The browser holds one event stream open (`GET /api/events`). The first message carries the whole state. Later messages carry only the keys that changed, each one complete. Only `loads`, which says how busy the machines are, comes in parts: `changed` has the machines that have news. The stream is compressed.
4. Screens in `src/features` read that state. They never fetch it themselves.

When a system stops answering, its driver reports the failed connection and nothing else. The last known values stay on screen with their age.

## The path of an action

1. A screen sends a `POST` request to its feature's API.
2. The API starts an operation through `den.operations`. An operation has a title, steps, a log of what happened and a result. Only one operation runs at a time per target.
3. The operation calls a method on a driver. The method resolves when the change is really done.
4. The operation is part of `DenState`, so every open browser follows it live. Finished operations stay in SQLite as history.

An operation that takes too long stays open and says so. It ends when the driver knows the result, because a change that was sent can't be called back, and a second one on top of it could do harm.

While a backup runs, the machine's report of its backups has a `run` for each item and target, with its `state` and, during the upload, its `percent`. The agent keeps this in memory, so it's gone after a restart. The field is optional: a den drops fields that it doesn't know (`src/agent/shape.ts`), and an agent from before doesn't send it. A new value of `state` would not be dropped. A den that doesn't know it refuses the whole message.

A change of an app, a VM, a backup or the machine itself goes on without the den. Its driver calls `progress.continues` with the id of the request, and the den that starts next asks the machine for the result under that id. It shows the same operation until then. This is also how an update of SnakeDen itself ends with its real result. When config changes are applied, SnakeDen comes last, and only if everything before has worked. A den that starts again in the middle of them waits for the one that runs, and then asks the person to apply the rest.

All other operations are interrupted when the den restarts, and it does not resume them. It shows the real state again before anyone can retry. The exception is a step that restarts the den itself, such as a restart of its machine. The driver marks it with `restartsDen`, and the next den takes it as done.

## Folders

| Folder                 | What it holds                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`          | Reads the settings and starts the den                                                                                |
| `src/start.ts`         | Puts the parts of the den together                                                                                   |
| `src/core`             | Types, settings, login, SQLite, state, operations. Knows no vendor.                                                  |
| `src/drivers/<system>` | Everything that knows one system. `agent` speaks with machines, and `sample` is a pretend homelab.                   |
| `src/agent`            | The program that runs on each machine. See [Machines](machines.md).                                                  |
| `src/agent/apps`       | The part of it that runs apps. See [How the agent runs apps](apps.md).                                               |
| `src/agent/backups`    | The part that makes [backups](backups.md)                                                                            |
| `src/agent/machine`    | The part that makes the machine what its `machine.toml` says. See [Machines](machines.md#the-settings-of-a-machine). |
| `src/agent/docker`     | All that the agent knows about Docker and Compose                                                                    |
| `src/command`          | The [command line](command-line.md#from-another-computer) for other computers, which talks to the den                |
| `src/agent/setup`      | Parts for a command that sets up the first machine. Nothing uses them yet.                                           |
| `src/config`           | Reads and checks the [config repo](config-repo.md). The agent, the den and a command use it.                         |
| `templates`            | The apps that can be installed from the catalog. See [Writing a template](templates.md).                             |
| `src/features/<name>`  | One feature: its API (`api.ts`), its screens and its tests                                                           |
| `src/web`              | The app shell, the shared components, the live state and the service worker                                          |
| `src/demo`             | The app and a den in one page without a server. See [The demo](interface.md#the-demo).                               |
| `e2e`                  | Tests in a real browser, run against the sample system                                                               |

Features may import from `src/core`, `src/config` and `src/web`, never from each other or from a driver. There are two exceptions: Activity and Inbox display messages from notifications, and the home den shares the devices for notifications and tells them when the main den is down. The shell imports from the notifications too, for the settings page and the service worker. Code moves to a shared folder when a second feature needs it.

## HTTP API

Every path except the login and the app shell needs a session, and a few also take [a key](#keys-for-the-command-line). A failed request answers with `{ "problem": "..." }`, a sentence written for people.

| Request                                            | What it does                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                                  | Answers `{ "ok": true }` without a login                                                                                                                                                                                                                                                                                     |
| `GET /api/session`                                 | Answers `{ "loggedIn": true }` or `false`, without a login                                                                                                                                                                                                                                                                   |
| `POST /api/login`                                  | `{ password }`, starts a session                                                                                                                                                                                                                                                                                             |
| `POST /api/login/passkey/begin`                    | Answers with `{ request? }`, a `PasskeyRequest`. It's missing when there is no passkey. No login needed.                                                                                                                                                                                                                     |
| `POST /api/login/passkey`                          | `{ id, clientData, authenticatorData, signature }` as the browser gives them, in base64url. Starts a session.                                                                                                                                                                                                                |
| `POST /api/logout`                                 | Ends the session                                                                                                                                                                                                                                                                                                             |
| `GET /api/events`                                  | Streams `state` events with a `Partial<DenState>`. After the first one comes `app`, with the `version` of the web app                                                                                                                                                                                                        |
| `POST /api/apps/action`                            | `{ id, action, update?, otherChanges? }`, answers with the `Operation`. `update` is `{ id, commit }` of the new version that the person saw, and `otherChanges` the id of what else Git has for the app. The den refuses if either is another one by now.                                                                    |
| `POST /api/apps/check-updates`                     | All machines ask the registries for new versions of their apps. Answers with `{ count }`, how many apps have one                                                                                                                                                                                                             |
| `GET /api/apps/notes?id=&update=`                  | The release notes of a new version, as `{ notes }` in plain text                                                                                                                                                                                                                                                             |
| `POST /api/apps/undo`                              | `{ id, earlier, installed }`, answers with the `Operation`. `earlier` is the id of one of `App.earlier`, and `installed` is that of the app. This and the next one are refused if another version is installed by now.                                                                                                       |
| `GET /api/apps/behind?id=`                         | `{ names }` of the apps that nobody could open anymore without this one, because it asks for their login                                                                                                                                                                                                                     |
| `POST /api/apps/remove`                            | `{ id, installed, keepData, fromGit }`, answers with the `Operation`. `fromGit` takes its files out of the repository too. For an app that only Git has, `installed` is missing.                                                                                                                                             |
| `GET /api/install/catalog`                         | The apps that can be installed, as `{ templates }`                                                                                                                                                                                                                                                                           |
| `GET /api/install/site?machine=`                   | An `InstallSite`: which names and addresses are taken there, its pools, and what is in the way                                                                                                                                                                                                                               |
| `POST /api/install/read`                           | `{ machine, compose, env }` with a pasted Compose file, answers with an `OwnApp`: what to ask, and what has to change. This and the next two answer with `{ mistakes }` when something is wrong.                                                                                                                             |
| `POST /api/install/plan`                           | An `InstallRequest`, answers with an `InstallPlan` that has every file. No password is in it.                                                                                                                                                                                                                                |
| `POST /api/install/start`                          | An `InstallRequest` with `plan`, the id of the plan that the person saw. Answers with the `Operation`. The den refuses if the plan is another one by now.                                                                                                                                                                    |
| `GET /api/apps/settings?id=`                       | The files in Git behind an app, as `{ files, secrets?, access? }` with a `SettingsFile` for each. `access` is what the page needs to know about the other apps of the machine to show who can open this one. `secrets` has only names, and is missing when they can't be changed.                                            |
| `POST /api/apps/settings`                          | `{ id, files, secrets?, otherChanges? }`, answers with the `Operation`. Each entry in `secrets` is `{ name, value }`, and none of the answers has a value. Each entry in `files` is `{ file, seen, text }`. `seen` is the `version` of the file that the person started from. The den refuses if Git has another one by now. |
| `GET /api/apps/logs?id=&lines=`                    | Streams `lines` events with `LogLine[]`                                                                                                                                                                                                                                                                                      |
| `POST /api/vms/action`                             | `{ id, action }`, answers with the `Operation`                                                                                                                                                                                                                                                                               |
| `GET /api/vms/options?machine=`                    | What a new VM can have there, as `VmOptions`                                                                                                                                                                                                                                                                                 |
| `POST /api/vms/add`                                | `{ machine, name, cpus, memory, size, pool, autostart, image, login, keys or github }`, or `iso` in place of the last ones. `size` is in GB and `memory` in GiB. `github` is a user name, and the den gets the public keys from there. Answers with the `Operation`.                                                         |
| `GET /api/vms/settings?id=`                        | What `machine.toml` says about a VM, as `VmSettings`                                                                                                                                                                                                                                                                         |
| `POST /api/vms/settings`                           | `{ id, cpus, memory, size?, autostart, withoutIso? }`, answers with the `Operation`. `size` is in GB, and is left out when the disk stays as it is.                                                                                                                                                                          |
| `POST /api/vms/remove`                             | `{ id, keepDisk, disk? }`, answers with the `Operation`. `disk` is the one that the person saw, and goes only without `keepDisk`.                                                                                                                                                                                            |
| `POST /api/vms/save`                               | `{ id }`, saves a state, answers with the `Operation`                                                                                                                                                                                                                                                                        |
| `POST /api/vms/undo`                               | `{ id, state }`, goes back to one of `Vm.states`, answers with the `Operation`                                                                                                                                                                                                                                               |
| `POST /api/vms/delete-state`                       | `{ id, state }`, answers with the `Operation`                                                                                                                                                                                                                                                                                |
| `GET /api/vms/console?id=&columns=&rows=`          | A WebSocket with the bytes of the text console. A text from the browser is `{ columns, rows }`, and the last one from the den `{ problem? }`.                                                                                                                                                                                |
| `GET /api/shares/options?machine=` or `?share=`    | Folders and people to choose from, and what the share is now, as `ShareOptions`                                                                                                                                                                                                                                              |
| `POST /api/shares/save`                            | `{ id?, machine, kind, path }` with `name`, `users`, `writers` and `passwords` for `smb`, or `clients`, `user` and `isWritable` for `nfs`. `writers` are those of the users who can change files. Without `id`, it's a new one. Answers with the `Operation`. No answer has a password.                                      |
| `POST /api/shares/remove`                          | `{ id }`, answers with the `Operation`                                                                                                                                                                                                                                                                                       |
| `GET /api/backups/selection?machine=`              | Returns a revision of the machine settings, available folders and destinations, VM disks and the current selection.                                                                                                                                                                                                          |
| `POST /api/backups/selection`                      | Submit `{ machine, revision, folders, vms }`. Each folder supplies `path` and `to`. Each VM supplies `name` and `pool`. Returns the operation that saves and applies the selection.                                                                                                                                          |
| `GET /api/backups/vm-copies?id=`                   | Returns the VM's current and previous disks, available snapshots, the next unused destination and a settings revision.                                                                                                                                                                                                       |
| `POST /api/backups/vm-copies`                      | Submit `{ id, revision, action, disk }`. For `restore`, include the snapshot name (`snapshot`), its ZFS identifier (`guid`) and the future copy dataset (`to`). For `rollback`, use the previous disk. Returns the operation.                                                                                                |
| `POST /api/backups/run`                            | `{ id, action }` of a target, answers with the `Operation`. `action` is `back-up`, `check-backups`, `repair-backups` or `test-backups`.                                                                                                                                                                                      |
| `POST /api/backups/stop`                           | `{ id }` of a target, answers 204 when nothing runs there anymore. What runs then ends as `stopped`, which is no failure.                                                                                                                                                                                                    |
| `POST /api/backups/delete-future`                  | `{ id }` of a target, deletes the backups that an alert has named because of their date. Answers with the `Operation`.                                                                                                                                                                                                       |
| `GET /api/backups/list?machine=&item=`             | The backups of a `BackupItem` in all targets, as `{ backups, problems }`. `problems` has the targets that couldn't be asked.                                                                                                                                                                                                 |
| `GET /api/backups/browse?target=&backup=&path=`    | What is in a folder of a backup, as `{ entries, isCut? }`                                                                                                                                                                                                                                                                    |
| `POST /api/backups/restore-files`                  | `{ target, backup, path }`, answers with the `Operation`. It works while a backup runs.                                                                                                                                                                                                                                      |
| `POST /api/backups/restore-app`                    | `{ item, target, backup, version, accepts? }`, answers with the `Operation`. If it fails with `asks`, nothing has changed, and the same request works with these words in `accepts`. `restores` of the operation has the rest of the request.                                                                                |
| `POST /api/backups/restore-machine`                | `{ id }` of a target, answers with the `Operation`                                                                                                                                                                                                                                                                           |
| `POST /api/backups/targets`                        | `{ machine, name, kind, … }` of a new target, with a `password` for the first one and `rclone` for an online storage. Answers with the `Operation`. No answer has either of them.                                                                                                                                            |
| `POST /api/automations/run`                        | `{ id }`, answers with the `Operation`                                                                                                                                                                                                                                                                                       |
| `POST /api/automations/stop`                       | `{ id }`, answers with 204 when the run is over                                                                                                                                                                                                                                                                              |
| `GET /api/automations/log?id=`                     | `{ lines }` with the end of what the run of now has said, or else the last one                                                                                                                                                                                                                                               |
| `GET /api/automations/options?app=`                | For the form, `{ parts, automation? }`. With `automation=` in place of `app=`, also how that one is in Git, with `seen` as a name for it.                                                                                                                                                                                    |
| `GET /api/automations/next?app=&schedule=`         | `{ at? }`, the next time of a schedule by the clock of the app's machine                                                                                                                                                                                                                                                     |
| `POST /api/automations/save`                       | `{ app, name, when, work }` for a new one, or `{ id, seen, name, when, work? }`. Answers with the `Operation` and the `automation` that it's about, or with `preview: true` only with `{ files }`. After a try that failed, `tried` has its answer.                                                                          |
| `POST /api/automations/switch`                     | `{ id, on }`, answers with the `Operation`                                                                                                                                                                                                                                                                                   |
| `POST /api/automations/remove`                     | `{ id, image? }`, answers with the `Operation`. `image` replaces that of a build.                                                                                                                                                                                                                                            |
| `POST /api/config/check`                           | `{ id }` of a config source, answers 204 when the check is done                                                                                                                                                                                                                                                              |
| `POST /api/config/apply`                           | `{ id, commit, seen }`, answers with the `Operation`. `commit` is the id of the commit that the person saw. `seen` is the list of changes that the person agreed to, as `{ id, kind }`. The den refuses if the source holds another one by now.                                                                              |
| `POST /api/machines/invite`                        | `{ name }` of a new machine or `{ id }` of one with `canSetUpAgain`, answers with an `Invitation`. Only this answer has the command.                                                                                                                                                                                         |
| `POST /api/machines/save-key`                      | `{ id, publicKey }`, adds the key of the machine to `.sops.yaml` in Git, and `machine.toml` if the machine has none, in one commit. Answers 204. `publicKey` is that of `missingKey`.                                                                                                                                        |
| `POST /api/machines/dns/pause`                     | `{ id, pause }`, answers 204 when Pi-hole on that machine lets everything through for five minutes, or blocks again                                                                                                                                                                                                          |
| `POST /api/machines/updates/check`                 | `{ id }`, answers 204 when the machine has looked for a system update                                                                                                                                                                                                                                                        |
| `POST /api/machines/updates/download`              | `{ id, seen }`, answers with the `Operation`. `seen` is the id of the new version that the person saw. This and the next ones fail if the machine has something else by now.                                                                                                                                                 |
| `POST /api/machines/updates/resume`                | `{ id }`, answers with the `Operation`                                                                                                                                                                                                                                                                                       |
| `POST /api/machines/restart`                       | `{ id, seen, apps, update? }`, answers with the `Operation`. `seen` is the `bootId`, and `apps` the ids of the apps that the question named. With `update`, the id of the new version, the machine comes back with that one.                                                                                                 |
| `POST /api/machines/go-back`                       | `{ id, seen }` or `{ id, version }`, answers with the `Operation`. `seen` is the id of the previous system, and `version` one of `updates.versions`.                                                                                                                                                                         |
| `GET /api/machines/changed-file`                   | `?id=&file=` with the id of a file from `changedFiles`, answers with its `diff`                                                                                                                                                                                                                                              |
| `POST /api/machines/disks/test`                    | `{ id, disk, length }` with `short` or `long`, answers 204 when the test has begun                                                                                                                                                                                                                                           |
| `POST /api/machines/update-agent`                  | `{ id }`, answers with the `Operation`                                                                                                                                                                                                                                                                                       |
| `POST /api/machines/remove`                        | `{ id }`, answers with the `Operation`. The den refuses while apps run there, unless the machine is offline.                                                                                                                                                                                                                 |
| `POST /api/machines/expel`                         | `{ id }`, removes a machine that can't be trusted anymore, whatever runs there. Answers 204.                                                                                                                                                                                                                                 |
| `GET /api/connections/one?id=`                     | A `ConnectionPage`: facts, tokens without their values, the last 24 hours and the latest events. `id` is that of a `ListedConnection`.                                                                                                                                                                                       |
| `POST /api/connections/test`                       | `{ id }`, asks the service at the address from the settings, and answers with `{ tookMs }`                                                                                                                                                                                                                                   |
| `POST /api/connections/replace-token`              | `{ id, tokens: [{ name, value }], otherChanges }`, tests the new tokens, saves them encrypted and answers with the `Operation`. Without tokens, it saves those that are in use and not saved. See [Connections](#connections).                                                                                               |
| `POST /api/profile`                                | Send `{ name }` to set the greeting for every device. An empty name removes it.                                                                                                                                                                                                                                              |
| `POST /api/profile/home`                           | In the main den, send `{ revision, sections }` to save the shared Home layout. Use `null` for `sections` to reset it.                                                                                                                                                                                                        |
| `GET /api/operations?before=&target=&kind=&failed` | Older operations, newest first, as `{ operations, more }`. `before` is the id of the last one you have.                                                                                                                                                                                                                      |
| `GET /api/passkeys`                                | `{ passkeys }`, each with its name, when it was added and when it was last used. `isOwn` marks the one that has opened this session, and `otherHost` one of an earlier `DEN_URL`.                                                                                                                                            |
| `POST /api/passkeys/begin`                         | `{ password, name }`, answers with a `NewPasskeyRequest` for the browser                                                                                                                                                                                                                                                     |
| `POST /api/passkeys/add`                           | `{ name, clientData, attestation }`, the last two as the browser gives them, in base64url. Answers with the passkey.                                                                                                                                                                                                         |
| `POST /api/passkeys/rename`                        | `{ id, name }`, answers 204                                                                                                                                                                                                                                                                                                  |
| `POST /api/passkeys/remove`                        | `{ id }`, ends every session that it has opened, and answers 204                                                                                                                                                                                                                                                             |
| `GET /api/keys`                                    | The keys of the command line, as `{ keys, install, logIn }`. The other two are commands to show.                                                                                                                                                                                                                             |
| `POST /api/keys/find`                              | `{ code }`, answers with `{ code, name, expiresAt }` of the computer that waits with it                                                                                                                                                                                                                                      |
| `POST /api/keys/allow`                             | `{ code, rights }` with `look` or `change`, answers with the key, without what is secret in it                                                                                                                                                                                                                               |
| `POST /api/keys/refuse`                            | `{ code }`, answers 204                                                                                                                                                                                                                                                                                                      |
| `POST /api/keys/remove`                            | `{ id }`, answers 204                                                                                                                                                                                                                                                                                                        |
| `POST /api/keys/ask`                               | `{ name }`, answers with `{ code, expiresAt }`, without a login. The key is in the header.                                                                                                                                                                                                                                   |
| `GET /api/keys/own`                                | How it stands with the key of the request, as a `KeyAnswer`, without a login                                                                                                                                                                                                                                                 |
| `POST /api/keys/end`                               | Removes the key of the request, and answers 204                                                                                                                                                                                                                                                                              |
| `POST /api/home-den/add`                           | `{ machine }`, the id of one at home. Answers with the `Operation`. This and the next two belong to the main den.                                                                                                                                                                                                            |
| `POST /api/home-den/remove`                        | Answers with the `Operation`                                                                                                                                                                                                                                                                                                 |
| `POST /api/home-den/machines`                      | `{ id, use }`, whether the machine listens to the home den. Answers 204.                                                                                                                                                                                                                                                     |
| `GET /api/home-den/shared`                         | Streams `shared` events to the home den, with all that both share. Needs the token of the home den.                                                                                                                                                                                                                          |
| `POST /api/home-den/alive`                         | The home den says that it's there. Needs its token, and answers 204.                                                                                                                                                                                                                                                         |
| `/api/notifications` and below                     | See [Notifications](#notifications)                                                                                                                                                                                                                                                                                          |

Both streams close when the session ends, and after a day at the latest, so that the login is checked again. Both send a `heartbeat` event every 20 seconds. A browser that hears nothing for longer has lost the connection and should open a new one. The log stream finishes with an `end` event, or with a `problem` event that holds `{ problem }`. The browser must close it then, because it reconnects otherwise.

Ids travel in the body or the query because they contain a slash.

## Shared Home layout

The main den saves each Home section as a name and an ordered list of tile IDs in its SQLite preferences. For apps and configured bookmarks, the client derives the IDs from the tile keys. Each link added in **Edit Home** has a random ID that survives a rename or address change. The browser matches the IDs to available tiles. A missing machine leaves its tiles out of view until it returns.

The main den saves link names and addresses in a separate preference in the same transaction as the layout. Older clients can save positions without replacing saved links. An explicit empty link list removes all custom links. A layout reset preserves the links.

The main den accepts a write only if the revision matches the stored value. The first write uses revision zero. Save and reset both increase the revision. A stale editor receives HTTP 409 and must reload before saving. The home den receives the layout and links with the shared profile and caches them for outages.

## Settings

The den reads its settings from environment variables. It knows its machines from its database, because each of them joins.

| Variable                      | Meaning                                                                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DEN_URL`                     | The address that people open, for example `https://den.example.com`. It must use HTTPS, except on `localhost`.                                   |
| `DEN_PASSWORD`                | The login password, at least 12 characters                                                                                                       |
| `DEN_SESSION_KEY`             | At least 32 random characters. Signs sessions.                                                                                                   |
| `DEN_DATA`                    | The folder for the database and keys. Default `/data`. With `SAMPLE`, the den uses the folder `sample` in it.                                    |
| `PORT`                        | The port to listen on. Default `4400`.                                                                                                           |
| `NTFY_URL`, `NTFY_TOKEN`      | The ntfy server, and a token that can read                                                                                                       |
| `NTFY_TOPICS`                 | The topics to begin with, separated by commas. It counts only until the den has a list of its own, see [Topics](#topics).                        |
| `GITHUB_REPO`, `GITHUB_TOKEN` | The repository with the config of the apps, as `owner/name`, and a fine-grained token for it. See [New versions of apps](#new-versions-of-apps). |
| `GITHUB_MACHINES_TOKEN`       | Another fine-grained token for the repository, with only Contents (read). Every machine gets it. Leave it out if the repository is public.       |

A [home den](home-den.md) needs `DEN_URL` and these two, and none of the others but `DEN_DATA` and `PORT`. The main den writes them into the config repo.

| Variable       | Meaning                                                  |
| -------------- | -------------------------------------------------------- |
| `MAIN_DEN_URL` | The address of the main den                              |
| `HOME_DEN_KEY` | The key of the home den. Only the main den can make one. |

Any of them can also stand in a file, one `NAME=value` on each line without quotes. `DEN_SECRETS` is the path of that file. A variable in the environment wins. Use this for secrets, because everyone who may use Docker on the machine can read the environment of a container.

`bun dev` needs none of them. It uses the sample system and the password `snakeden`, and listens only on `localhost`. `SAMPLE` chooses the pretend homelab: `homelab`, `calm` (no problems) or `empty` (a machine with nothing on it).

If a setting is wrong, the den stops and lists every mistake in its log.

Keep these things in mind:

- The den needs a host name of its own and a reverse proxy with HTTPS.
- The image runs as user 1000. If you choose another one with `user`, the volume at `/data` must belong to that user.
- The user of `NTFY_TOKEN` needs read access to every topic that SnakeDen follows. A topic without it is left out, with an alert.
- If GitHub or ntfy can only be reached through something with a certificate from an authority of your own, mount the certificate of that authority and set `NODE_EXTRA_CA_CERTS` to its path.

## Security

- The session is a signed token in a cookie that page scripts cannot read. The browser sends it only to the host of `DEN_URL`, never to the names below it, because other apps could live there. With a [home den](home-den.md#what-both-share), the browser also sends it to the names below that host.
- The den keeps no list of sessions. A session ends after 30 days without use, and at the latest 180 days after the login. To end all of them at once, change `DEN_PASSWORD` or `DEN_SESSION_KEY`. This also ends every key of the command line and closes the [home den](home-den.md#what-both-share), but [passkeys](#passkeys) stay. Logging out removes the cookie from that browser. Only the answer of `/api/events` renews a session, because a slow answer could arrive after a log-out and bring the cookie back.
- A device that gets notifications keeps getting them after such a change, because it needs no session for that. If you lost a device or somebody else knew the password, also remove the devices that you don't trust under Notifications in Settings, and the passkeys that you don't know under Login.
- Every request that changes something must come from the den's own origin. Other apps on the same domain count as strangers. Their pages can't open the den's streams either.
- The page may load code only from the den. Bun's development server cannot send that rule for the page, so test anything that loads from another address with `bun run build` and `bun start`.
- Text from logs, messages and alerts is always shown as text, never as HTML.
- The den asks registries about the images of a pasted Compose file. It asks only names that lead to the internet, and checks each redirect too, so a file can't make it ask something in the home network.
- The den adds and removes whole folders in Git only for [apps](installing.md), as `<machine>/<app>`. The names of the files in there come from the den, never from a pasted file or a machine.
- The tokens for GitHub and ntfy stay in the den. No reply to the browser contains them. Machines get only `GITHUB_MACHINES_TOKEN`, which can read and nothing else. Whoever ends the TLS connection to the den, such as a reverse proxy, can read it, and also the value of a secret or the password for backups while you save it.

### Passkeys

A passkey opens the den in place of the password, with a fingerprint, a face or the screen lock. The session after that is the same. `src/core/webauthn.ts` checks the answers of browsers after the [standard](https://www.w3.org/TR/webauthn-3/), `src/core/passkeys.ts` keeps the list, and `src/web/passkeys.ts` asks the browser.

- **What the den keeps.** The public key of each passkey, a name, a counter and two times. Nobody can log in with that, so a stolen database is no help.
- **What it accepts.** Keys with ES256, Ed25519 or RS256. The device must have checked who holds it, so a stolen security key alone opens nothing. The den doesn't ask for a proof of who has made the device.
- **What it opens.** A session with the id of the passkey in it. When you remove the passkey, all of its sessions end, with their open pages. If the browser that you remove it in has logged in with it, that one is logged out too, so that nobody can keep a way in by removing its trace. Sessions that began with the password stay. A home den ends them as soon as it hears of it from the main den.
- **Where it works.** Only at the address in `DEN_URL`. The browser signs this address with each answer, so a page that only looks like the den gets nothing that it could use.
- **Challenges.** Each answer belongs to a challenge from the den, which works once, for 15 minutes, and only for the login or only for adding. The den signs its challenges and keeps none of those that are open, or a stranger could fill its memory. After a restart, it takes no older ones.
- **Copies.** Some devices count how often they were used. If the counter doesn't go up, there may be a copy, and the den refuses the passkey. Passkeys that several devices share always say zero, and can't be checked like this.
- **Wrong tries.** They count together with [wrong passwords](#wrong-passwords).
- **Adding one needs the password again.** Otherwise anyone who finds an open browser could add a passkey, and come back with it at any time. Keys of the command line can't see, add or remove passkeys.
- **A new password keeps the passkeys.** It ends every session, but a passkey is no copy of the password. So if somebody else knew the password, also remove each passkey that you don't know.
- **A lost device.** Remove its passkey. The browser on it may also know the password, so change that too. Then remove the device under Notifications in Settings. Keys for the command line that somebody has allowed from it end with the old password.
- **An old backup.** It brings back passkeys that you have removed since then, and their sessions. After you have restored the database, review Login on the Access tab in Settings.

The password always works, so losing all devices with a passkey locks nobody out. [Setting up](setup.md#change-the-password) explains how to change it, also when it's lost.

A passkey belongs to the host in `DEN_URL`. If you change that, every passkey stops working, and the way in is the password. The list still shows the old ones with their address, and you can remove them. Browsers also let a passkey work for the names below its host, so the ones of the main den open the [home den](home-den.md#what-both-share) too. The main den sends it their names and public keys. Each den keeps its own counter and its own time of the last use.

### Keys for the command line

[Another computer](command-line.md#from-another-computer) uses the den with a key of its own. The code is in `src/core/keys.ts`.

1. The computer makes a random key of 256 bits and sends it to the den with its name. The den remembers only the hash, and answers with a code.
2. A person who is logged in enters the code, or opens an address that has it. Only now does the app show the name of the computer. The person chooses the rights and agrees.
3. The den saves the name, the rights and the hash. The computer has asked with its key every two seconds, and hears that it is allowed.

What this protects from, and what it doesn't:

- **A stolen database.** It has only hashes, and nobody can find a random key by its hash.
- **Guessing.** A code opens nothing by itself, because only a person who is logged in can use it. It ends after 10 minutes. After five wrong codes, the den makes everyone wait. The computer waits for the answer with its key, not with the code.
- **A stranger who asks for a key.** Anyone can ask, but nothing that a stranger says appears in the app before somebody enters the code. The name has no invisible characters, so it can't look like another one through them. Each client can have five computers waiting, and all together 200. When it's full, a login has to wait a few minutes.
- **A trick.** Somebody could send you an address with a code of their own computer. The den can't tell that. So the page says to agree only right after you have run the command yourself and see the same code there.
- **Other websites.** A key only counts in the `Authorization` header, which no page of another site can send. A cookie next to it is ignored, so a key never gets the rights of a session, nor a session those of a key. What changes something must still come from the den's own origin, which the program names itself.
- **A stolen key.** It opens only the paths that `src/core/keys.ts` lists, and a new path stays closed until somebody adds it there. With "Can only look", all of them are reads. With "Can also make changes", a thief can stop and restore apps, but not get another key, lock you out, see a secret, or install anything that isn't in Git or a newer version of it. Logs can hold secrets that an app has written. "Remove key" also ends open streams, and requests that haven't arrived completely.
- **A wrong den.** The program sends its key only to the address that you have logged in to, never without HTTPS, and it follows no redirects.
- **An app that writes to the terminal.** The program takes all control characters out of what it shows.

The programs under `/command` need no login. There is nothing secret in them.

### Wrong passwords

After five wrong passwords or passkeys, a client has to wait one second. Each further one doubles the wait, up to five minutes. The den counts per client, because a shared count would let a stranger lock everyone out. With IPv6, a whole /48 network counts as one client. One person easily gets that much, and could otherwise use a new address for every guess.

Behind a reverse proxy, every connection comes from the proxy. The den then takes the last address in the `X-Forwarded-For` header, which is the one that the proxy added. Clients can make up every address before it. The den reads the header only when the connection comes from a private address. Three rules follow for the setup:

- The reverse proxy must send `X-Forwarded-For`. Otherwise all browsers and all machines that connect count as one client.
- Let only the reverse proxy reach the den's port. Anyone else in the private network could make up the header and guess without waiting, or pose as the den and read the password. On a machine of SnakeDen, [the network `den`](config-repo.md#the-network-den) does that. There, the den believes only the address of Traefik.
- If a second proxy stands in front of the first, all of its visitors count as one client, unless the first proxy is set up to pass their addresses on as the last entry.

## New versions of apps

Each machine asks the registries of its images for newer versions. The den shows what it has found at the app, and "Update app" writes the version into the config repo and installs it. The same happens with versions that a machine has [built itself](automations.md#build-an-image-on-the-machine). The den writes one kind of version into Git without a question: an image that a machine [had to build anew](apps.md#builds-from-a-folder-of-the-app), because the one in Git is gone.

Three parts work together here. The agent looks (`src/agent/apps/newer-images.ts`), because it has the sign-ins for private images. The GitHub driver is an `UpdatesDriver`, which writes versions into Git. The third is an `AppsDriver`, and there is one for each machine. Its code is in `src/drivers/agent/apps-driver.ts`.

### Setup

1. On GitHub, open Settings, Developer settings, Fine-grained tokens, and create a token for the config repo with the permission Contents (read and write). GitHub adds Metadata (read) by itself. This is `GITHUB_TOKEN`. A token ends on the date that you choose. The page of GitHub under "Connections" in Settings shows it, and SnakeDen warns you two weeks before, also about `GITHUB_MACHINES_TOKEN` and the token of a machine for `ghcr.io`.
2. Set `GITHUB_REPO` and `GITHUB_TOKEN`.
3. For private images, add a `[[registry]]` to [`machine.toml`](config-repo.md#machinetoml).

Without a token, or in a [home den](home-den.md), nobody writes to Git, and no versions are offered.

### Which versions count

An app with `updates = "auto"` installs new versions without asking, so two things have to be right: the name of the version, and proof that people should use it.

**The name** decides what is offered. `src/config/newer-tags.ts` sorts each tag into one of four groups:

- **A small step.** Every part of the tag is understood and of the same form as in Git: the same words before and after the numbers, and as many numbers. Only a number after the first one goes up.
- **An unclear step.** The first number is the same, but something else differs. For example, `12.4.1` comes after `12.4`, or `18.5-alpine3.21` after `18.4-alpine3.20`.
- **A major step.** The first number changes. Only the next major version is offered, in its newest release: after `30.0.6` comes `31.0.9`, also when `35.0.4` is out. Many projects don't let anybody leave one out. The page of the app names the highest one too. When a number was never used, the one after it is next.
- **Nothing.** Not even the order is clear, so the version isn't offered.

**The proof** decides about small steps only. `src/agent/apps/version-proof.ts` looks for it in the registry. Without it, the version is offered as an unclear step, and the app shows the reason:

- **Only a number after the second one changes**, as from `1.2.3` to `1.2.4`, or the same version was built again. The new image must not be older than the one of now. An image says itself when it was made. If one doesn't, only a step between three plain numbers is made without asking.
- **The second number changes**, as from `1.2.3` to `1.3.0`, or the month or the day of a version that is a date. The project itself has to say that this is what people should use: the new image is the same one as `latest`, `stable`, `release` or the major version, such as `1`, or as one of these with the same words, such as `latest-alpine` or `3-management`. When that is a lower version than the highest one, as with a beta next to it, the lower one is offered. It also has to be made at most six months after the one of now, because nobody has tried a longer way. While it waits for you, the app still gets smaller steps by itself.
- **The tag has no version**, such as `latest` with a digest. Then the other tags say which step it is: the one with the version that leads to the same image, such as `35.0.4`. The agent remembers it while the tag and Git still agree, or takes the label `org.opencontainers.image.version`. A label alone isn't enough, because an image takes over those of the image that it's built on. If one of the two versions stays unknown, you decide. A tag such as `16` or `1.28` says itself how far it can go.
- **Before 1.0**, a new second number always waits for you.
- **GitLab** always waits for you, because it needs some versions in between.
- **Several images of one app with the same owner and the same version now**, such as a server and its helper, only move on together. While one of them can't, the others wait for you.

These rules decide more precisely:

- **Databases.** For MySQL, MariaDB, MongoDB, Percona, Cassandra, ScyllaDB, ClickHouse, CockroachDB, ArangoDB, Redis, Valkey, Neo4j, etcd, the vector extensions pgvecto.rs and VectorChord, Meilisearch, Qdrant, RabbitMQ, and PostgreSQL before 10, a change of the second number is a major step too, such as from `8.0` to `8.4`. Their data doesn't go back. The newest release with the same first number comes before one with another first number, so MySQL goes from `8.0` to `8.4`, and then to `9.7`.
- **Languages.** The same goes for Python, PHP, Ruby, Go, Elixir, Erlang and Perl, because a program can need changes for `3.13` after `3.12`. nginx and HAProxy have a stable series and a new one next to each other, so it counts for them too.
- **What the image is built on.** After `0.8.0-pg16` comes `0.8.1-pg16`. A tag with `-pg17` is only offered, as a major step, when the project has nothing newer for `pg16`. The same goes for a number without a word, such as the 18 of Node.js in `4.0.8-18`. When the numbers of a version begin with 0 or 1 and leave none out, they count builds and go up.
- **Processors.** Only a tag for the same processor counts, such as another one with `arm64v8-` or `-arm32v7`. Other words with a number in front stay the same too, such as `libtorrentv1-`.
- **Tags that move on.** `1.28` isn't a version when there is also a `1.28.0`. After `1.27` in Git comes `1.28`, and never `1.28.0`.
- **Dates.** A later date of the same form is a small step, such as `261223` after `240915`. A date never comes after a version, and `26.12.20261215` never after `26.12.1`.
- **Years.** When the first number is a year and the second one a month, as in `2026.12.1`, a new year is a small step like a new month. A year is a number from 2010 to next year.
- **A date with a commit.** For a tag such as `2026.12.22-3d7dbb6a3`, a project has a version after each change. The next one counts when it's a week newer.
- **Tries.** `2.0.0-beta.1` never comes after a finished version. Whoever runs one gets the next try of the same version, also with words behind it, as in `2.0.0-rc1-alpine`. Everything else is an unclear step.
- **Ids of commits.** A tag such as `git-e6b2915` says nothing about what came later, so nothing is offered. The number of a pull request doesn't either.
- **Old tags with a high number.** Many images have some from another way to count, such as `14.3.9` and `20.04.1` next to `5.3.1`. A major step may leave out one number at most, or begin to count in years, such as `26.4`. Any other number may have three digits more at most. A tag with more than eight numbers doesn't count. Another count of numbers only counts when it begins with a first version, such as `12.0` after `10.11.11`.

Nothing is ever lower than what Git has. When a project takes a version back, nothing happens.

`src/config/newer-tags.real.test.ts` has the expected answers for the real tags of more than 30 images.

With a digest behind the tag, the digest follows. SnakeDen then also offers the same tag when it leads to another image, as with `version-4.0.20.3014` after a new build. That is the only thing it can find for a tag without a version, such as `stable`. Without a digest in Git, only the tag changes.

All small steps of one app are one update, because its images often belong together. Its unclear steps are another one, and so are its major ones.

### How the machine looks

The agent asks about each image every six hours, and within five minutes when Git names another one. "Check for updates" on the page Apps asks right away. What it knows is in `newer-images.json` in the folder of the agent, so a restart asks for nothing.

- It asks each registry for one image after the other, and several registries at the same time. One that is down doesn't keep the others from answering.
- When a registry wants fewer requests, the agent leaves it alone for as long as it says, or for an hour.
- After another problem, it tries again an hour later. When that goes on for a day, the page of the app says why. "Check for updates" says it at once.
- Lists of tags and digests don't count as downloads. The agent gets a digest with `HEAD`.
- For the proof of a small step, it reads the image once, which also tells whether there is something for the processor of the machine. A registry counts this as two downloads, and Docker Hub allows 100 of them in six hours without a sign-in, for your whole home. So the agent uses at most 30 in six hours for each registry, and 10 for one app at a time. The other new versions follow later. "Check for updates" says so. What the image of now is made of, Docker on the machine knows.
- It reads nothing for unclear and major steps, because a person chooses those. If there is nothing for the processor of the machine, the update fails, and the app keeps the version that it has.

What a registry answers comes from outside:

- Only what can be a tag of Docker is read at all, so no answer can put a line into a Compose file. The den checks this again, and that the image is still the same one.
- A sign-in goes only to the registry itself or to another host of the same site, as from `registry-1.docker.io` to `auth.docker.io`, and never without HTTPS. Another one gets the question without the password. A redirect to another host doesn't take the token along.
- A registry in your home network counts, because your own file names it. Its answers can't lead to anything else there.
- The address of a repo on an image is only shown when it begins with `https://`.
- An answer may have 4 MB, and a list of tags 500 parts with a thousand tags each. What can't be read is remembered, so it costs its downloads only once.
- Neither the log nor a message has a token in it.

### Release notes

The den reads them from the releases on GitHub, when the image that is installed says in its label `org.opencontainers.image.source` which repo it comes from. They are all releases after the old version, up to the new one, and shown as text. `GITHUB_TOKEN` can read every public repo. For a private one, the page has a link and no notes, unless the token may also read its Contents.

### What an update does

1. The browser sends the id of the update that the person saw. Another version has another id.
2. The driver of the app makes sure that the app may be updated and still uses these files. It also refuses if Git has other changes for the app that the person didn't see. Nothing has been changed until here.
3. The GitHub driver changes the lines with these images in `compose.yaml`, in one commit on `main`. Everything else in the file stays, comments too. It compares the parsed YAML before and after, and refuses when Git names another image by now. If somebody else pushes at the same moment, it starts again from their commit.
4. The driver of the app looks at Git until it sees the new version. If Git got anything besides the new version since step 2, the update stops here.
5. The machine checks the files, downloads the new version, saves the data of the app, starts the version, and waits until the app is healthy.

### When a version doesn't work

The machine puts the version from before back, with its data from before. Then the den does the same in Git: it makes a new commit that changes the images in the lines of this update back, and nothing else. If somebody has changed the same lines since, the den leaves Git alone and says so. The version stays marked. A person can still try it once more, and a newer one takes its place.

The den takes a version back only when the machine has really tried it, or when the checks on the machine refuse its files. A machine that lost its connection says nothing about a version, so the version stays accepted, and "Update app" continues.

### Updates without a question

With `updates = "auto"` in its [`app.toml`](config-repo.md#apptoml), an app gets new versions by itself. The code is in `src/features/apps/automatic.ts`. It looks every 30 seconds, updates one app at a time on each machine, and takes the same path as a person. It leaves these to you:

- major steps, and those without [proof](#which-versions-count) that they are small
- versions that contain an image that went wrong before. When several images changed at once, those with another tag count, and not one that was only built again
- an app for which Git has other changes too
- an app that doesn't run well at the moment, because nobody could tell afterwards what broke it

An update that failed for another reason, such as a lost connection, is tried twice more, an hour apart. A failed update by itself always gives a notification.

### Other changes in Git

An update installs the newest commit, so also whatever else has changed in the files of the app since it was last started from them. The page of the app and the question before the update say so. The driver of the app finds these changes by comparing the files that the app was started from with those in Git, and reports them as `undeployed`. The den makes it look at Git when an app gets a new version. When the driver doesn't know both sides, the den says nothing.

"Start app" can install these changes too, when nothing is left of the app or when a part of it has never run. It asks first, and the den refuses a start from a browser that didn't know of them. All other apps start as they were.

A version that the den accepted itself isn't another change. The page of the app shows it as unfinished, and the settings page says that saving installs it too.

### When it stops in the middle

If something else than the version is in the way after step 3, Git has the version and the app doesn't run it. The den writes the version to the table `accepted_updates` before it writes to Git, so it knows this also after a lost answer or a restart. The app then says that it isn't using the version yet, and "Update app" continues with step 4 without a second commit. The page stays silent about this while the update runs, although the den reports the version as accepted from step 3 on: nothing says so while an operation targets the app, or while the machine reports it as busy, which covers a change that the den doesn't know of. The entry ends when the update is done. It also ends when the app turns out to run the version, or when Git has another one by then.

An update of SnakeDen itself ends the den in step 5. The agent goes on without it, and the next den asks the agent how it ended. If the new version doesn't start or doesn't answer, the old one comes back with its data from before the update, puts its version into Git again, and says so in the history and as a notification. A version that runs but never answers gets five minutes. `src/whole-system.own-den.test.ts` tries all of this with a real Docker, also with a [home den](home-den.md).

### Limits

- The den doesn't follow `extends` and `include`, and changes only the `compose.yaml` of an app.
- An image whose version is a variable, or that only a digest names, has no newer versions.
- The version has to stand in the file as Compose uses it. If the same text also decides something else, the den doesn't change it, and says what to write.
- An image can have a version whose name fits, although it isn't what comes next. For versions that are installed without a question, the proof is there to notice that. It believes what the project says about its own image.

### Rejected alternatives

- **Installing on every push.** It needs a webhook, which GitHub can't deliver to a private network. Nobody would see the steps, or a failure.
- **A bot that opens pull requests, such as Renovate.** It is one more service with access to the config repo, with rules of its own to learn. It can't see private registries without another copy of their passwords, and it doesn't know what a machine has built.
- **Pull requests that the den opens itself.** Each one needs a branch, which falls behind, gets conflicts, and can be changed or closed by somebody else. The den would have to notice all of that, only to merge its own proposal. The machine checks each version before it runs it, and takes it out of Git again when it doesn't work.
- **The den asks the registries.** It would need the passwords of all machines.

## Changing settings in Git

"Change settings" on the page of an app opens its files: `compose.yaml` as a form, the names of its [secrets](#secrets), and all others as text. It needs the same setup as [New versions of apps](#new-versions-of-apps). The page exists only for apps whose files come from the configured repository. A file that several apps use can be seen but not changed, because the other apps would not start again with it.

The commits go to the branch that the app is deployed from. They carry the name of the owner of the token and a message such as "Change the settings of Jellyfin". If a rule protects that branch, allow the owner of the token to pass it. Otherwise GitHub refuses, and the den says so.

### Backup selection and disk recovery

Use an owner browser on the main den for backup selection and VM recovery. The den checks the revision against Git before writing. It edits individual tables to preserve other machine settings. The selected pool determines the destination for a new VM backup. Saving unrelated changes preserves existing schedules and retention counts.

A disk switch runs in the machine's queue for configuration changes. The machine checks for pending changes before receiving a copy. The agent verifies the source volume and snapshot identifier, receives into an unused volume, and waits for the block device. Only then does the den commit the disk switch. A fresh destination for future copies prevents incremental backups from mixing the two disks. A failed switch can restore the previous settings only while the original disk still exists and Git still contains the attempted change. Both disks remain available for inspection.

### The form and the text

`compose-form.ts` turns the environment, the volumes and the ports of each service into rows. It never writes the whole file anew. It looks up where a value stands in the text and replaces only those characters, so comments, order, quotes and line breaks stay. Then it reads the result again. If anything differs besides the wanted rows, the form refuses the change. This needs the position of every value, which Bun's own YAML parser doesn't tell, so the den uses the package `yaml`.

The form leaves alone what it can't change safely: anchors, aliases, merge keys, `extends`, tags, texts of several lines, and volumes that Docker manages. The page says so and offers the whole file as text. The form and the text are two views of the same draft.

A value such as `${NAME}` is stored outside Git, and the form shows only its name. The form shows `${NAME:-value}` as text, because that value is in the file. A dollar sign that someone types becomes `$$`, as Compose wants it. Someone who types a value into a setting with a name like `DB_PASSWORD` or `API_KEY` learns before saving that anyone with access to Git could read it.

`compose-check.ts` finds what Compose or Docker would refuse, with its line. The browser runs it while someone types, and the den runs it again before it saves. The den then also runs the checks of the [config repo](config-repo.md#checks) over all files of the app. A mistake that the file in Git has already doesn't count, because the app runs with it. `COMPOSE_TEST=1 bun test src/features/apps/compose-check.test.ts` compares the check with the installed Docker Compose.

### Secrets

The values in `secrets.env` are encrypted for the machine of the app, and only that machine can open them. The den can't. So nobody can read a value here, but everybody who is logged in can replace one or add one.

When you save, the den sends the new values to the machine, which puts them into the file and sends it back encrypted. The den then saves that file in Git together with the others. The values are in no log and in no history. The browser forgets them when you leave the page.

`secrets/` holds files that apps read as a whole. Change those with [SOPS](config-repo.md#secrets).

### What saving does

Saving is one operation. It takes the same path as [an accepted version](#what-an-update-does), with these differences:

1. The den compares each file in Git with the one that the person started from. If somebody else has changed it, nothing is saved. The page keeps what was typed and can put changed rows on top of the new file. A text stays whole, and so does the form when it can't tell the changed rows apart. The page then warns that this undoes the changes in Git.
2. Each file is a commit of its own through GitHub's contents API, which gets the id of the old content and refuses if the file has another one. If only some of the files get through, the operation fails and names them.
3. The driver of the app waits until it sees the commit, or one that builds on it.
4. It installs them in the same way as a new version. If the app doesn't work with them, the machine goes back to the settings from before. Git keeps the new ones, so that you can correct them.

An app that is stopped can get new settings too, and starts with them. They may be just what it needs.

### Settings that Git has and the app doesn't use

If step 3 or 4 fails, or if the app was started from an older commit, the settings stay in the table `accepted_updates` as an `AppUpdate` with `settings`. The page of the app then says that it isn't using its new settings yet, and "Use new settings" continues without another commit. This also works after a restart of the den. The entry ends when the app was started from another commit than before the change, whoever did that, because every start takes the newest one. A start that had begun before the change can end after it, so the den asks GitHub how the two commits relate, and the entry stays if the app got the older one. The entry also ends when Git doesn't have the settings anymore: every file is again what it was before, someone replaced the history of the branch, or the files name another image than the settings did. The den looks for that with each look at GitHub, and before it uses the settings. Settings with which the app doesn't work wait in the same way, because the machine has gone back to the ones from before. Correct them and save again.

The table holds only Git's ids of the files and never their content. Neither the history nor the log says what was changed.

Saved settings aren't ["other changes"](#other-changes-in-git). The den recognises them by the id of the content of each file.

### Limits

- The list of keys that a service can have is from Docker Compose 5. The check refuses a newer one, unless the file has it already.
- The form shows only the environment, volumes and ports. It names an `env_file` but can't open it.
- Whoever takes a folder out or names another one has to move the files. The page says that they aren't moved.

### Rejected alternatives

- **Keeping the settings outside Git.** Git would no longer say what runs, and the next start from Git would take them back.
- **Writing the parsed file back as YAML.** Every library changes spaces, quotes or line breaks somewhere, and nobody could read the difference in Git.
- **One commit for several files.** It needs three more requests to GitHub's Git database. Almost every app has a single file.

## Connections

In Settings, open General to check the other den and shared services such as GitHub. For ntfy, open Notifications and select "Details" on the connection line above Topics. Use "Check connection" on a machine or backup destination to see its diagnostics. The link remains available when the machine or drive is offline.

Search by name to open any connection directly. Each detail page has a stable address under `/settings/connections/`. The browser and the den build the same list from live state with `listConnections` in `src/core/connection-list.ts`. A driver describes the service in `purpose` and supplies the state and actions in `details`.

### The last 24 hours

The live state only knows the present, so `ConnectionHistory` looks at the list every five seconds and writes a row into the database when a connection starts or stops to work, or fails for another reason. A quiet week is one row for each connection and each start of the den. `den_runs` says when a den ran. In the time between, nobody knows anything, and the page shows a gap in place of a guess. The same goes for a computer that slept for more than three minutes, and for one whose clock was wrong until now. Everything goes after seven days, except the newest row.

The events below it are the outages from the same rows, the times without the den, and what a driver has told with `events`, such as a commit or a message. The last 50 of each connection stay.

### Testing a connection

The browser sends the id of a connection and nothing else. The den asks the address from its settings, so nobody can point it at another one. The request to ntfy doesn't follow a redirect, because it has the token in it. A place for backups is tested by listing its backups, which needs the sign-in and the way to it.

### Replacing a token

The tokens of the den are in the secrets of its own app, encrypted for its machine. The main case is that one has ended, or both of GitHub's, because setup makes them on the same day. One request can carry both. The den goes in this order, so that it can always save again:

1. It asks whether Git has other changes for its own app. The machine installs all that Git has at once, so somebody has to see them first. The dialog shows them, and the request names the ones that it has shown.
2. It tests the new token without keeping it. `GITHUB_TOKEN` must be able to push, which Git tells without pushing. `GITHUB_MACHINES_TOKEN` may only read, and the two can't be the same, because the den wouldn't start then. `NTFY_TOKEN` must be able to read every topic.
3. It asks whether the old tokens still work. As long as they do, the change goes through them. One that has ended, lost its rights or belongs to an account that GitHub shuts out is of no use, so the den uses the new one from here on, and the machines get theirs at once. When the other token is of no use either, the request has to have a new one for it as well, and nothing changes until then.
4. The machine encrypts the tokens, Git gets them in one commit as every change of settings, and the machine restarts the den with them. The machine needs its new token for this step, because it reads the newest file of secrets from Git, and the new settings after that.

"In use" and "saved" are two things. A token counts as saved when the machine has installed it, and not when Git has it, because the machine can still go back to the version before. When step 4 fails, for example because the machine is off, the den goes on with the new tokens, but a restart would bring the old ones back. The page and the list say "Not saved yet", and "Try again" does step 4 again. To enter the same tokens again works too, also after a restart in the middle, and when Git has them but the app never got to start with them.

The value is in no operation, event, log or notification. `hideInLog` knows it before the test begins, in case that a service repeats it in an error.

`GITHUB_MACHINES_TOKEN` can end while the den itself still gets through. The connection works then, but it has a `problem`, which the list shows, and there is an alert. The den asks for it twice a day, each time that somebody tests the connection, and as soon as GitHub refuses `GITHUB_TOKEN`.

The den shows only what it knows. GitHub doesn't list what a fine-grained token may do, so the page has no such list. It names the last time that GitHub refused to save something, until saving works again. A rule of the repository that refuses a push says nothing about the token, so it doesn't count.

### Limits

- A den that isn't an app on one of its machines can't replace its tokens. They come from somewhere else then.
- The page of a machine shows tokens that only the machine has, such as the one for `ghcr.io`, with their end. They are replaced in Git.

### Rejected alternatives

- **Asking every connection once a minute for the history.** The drivers know already whether they have an answer.
- **Encrypting without a look at Git.** The machine knows its own key, so it could do that with a token that has ended. But it would build on an old file of secrets, and it couldn't install the new one afterwards.
- **Going past other changes in Git.** The new token is only in `secrets.env`, but the machine installs a commit and not a file.
- **Trying what a token may do by writing something.** Every test would leave a trace in the repository.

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

Each event has a key. Updates to an active event replace its message and device notification. A new alert can return a dismissed event to the Inbox. Routine status updates preserve dismissal.

The Inbox lists messages until you dismiss them, including messages you have read. Activity shows the same history, including dismissed messages. The den retains the 2,000 most recent entries, plus undismissed messages and unresolved problems. Each den stores its read and dismissal states in SQLite.

`watcher.ts` compares the live state with the inbox every five seconds. These rules keep it quiet:

- A machine or a connection must be gone for three minutes. It then gives one notification, and one when it is back.
- A problem that comes and goes for 15 minutes, and is never away for three minutes in a row, counts too. Otherwise a machine that keeps restarting would stay unmentioned, and hide every alert on it.
- A problem that comes back within half an hour of its end is over only after it has been away for ten minutes. So something that goes back and forth gives two notifications and then stays open. The drivers give a problem the same id each time for this.
- While a machine is offline, and for three minutes after it returns, nothing else on it counts: no alert, no connection, and no end of an alert.
- An alert must last 30 seconds before it is news, and must be gone for 30 seconds before it is over. An alert that gets worse is news again. A new title alone is not.
- A system that does not answer cannot end its alerts.
- When the home den and all of its machines are gone together, "Home is offline" stands for all of them.
- A resolved problem is marked as read, and its notification changes without a sound. Only the return of a machine makes one.
- A change that fails within 30 seconds goes only to the inbox, because whoever started it has seen it fail.
- A change that takes longer than its time limit gives one notification. Its end replaces that one, however old the change is by then.
- While an app is being changed, and for three minutes after that, no alert about it counts. If the change failed, an alert that began by then goes only to the inbox, because it has the same cause. Its end does too.
- An automation gives one notification for each failed run. Failures from before the last 24 hours are left out, so the first start of the den doesn't repeat old ones. A run that was started in SnakeDen is reported as a change instead.
- When the clock jumps, everything starts to last anew. A new time neither makes an outage look long nor hides one.

The inbox is on disk, so a restart repeats nothing.

A full disk stops the inbox and the queue. When the den can't save news because of that, it sends "SnakeDen's disk is full" to every device without them, and sets `diskIsFull` in the live state, which shows it on Home. News that comes in meanwhile is saved and sent once there is space again, if it is still true then. A device that heard about the full disk also hears when it has been over for 30 seconds. All of this counts as `critical`.

### Messages from ntfy

`src/drivers/ntfy` follows all topics through one connection. It stores the id of every message in the same transaction that changes the inbox. After an interruption it continues from a message that is a minute older than the newest one, and skips what it knows. Continuing from the newest would miss some delayed messages, because ntfy sends those a few seconds after the time that they carry.

Messages from before the den first followed a topic are marked as read and not sent to devices.

ntfy refuses the whole connection when one topic isn't allowed or has a name that it can't have, and doesn't say which. The den then asks about the topics by halves (`GET /<topics>/auth`), because ntfy allows only few requests: 60, and then one every five seconds. It follows the others, and shows an alert for the one that is left out. Every two minutes it asks about up to three of those that the token may not read. When a topic is back, the den continues it from where it stopped, although the other topics are further by then. The column `behind` in `ntfy_topics` has that place. A new topic begins with everything that ntfy still has, and that counts as old.

Priority 5 is critical, 4 is a warning, and 1 and 2 make no sound. When someone clears a message, its entry is marked as read. When someone deletes it, its entry disappears. A notification that is already on a device stays there, because closing it needs a push that shows nothing, and browsers withdraw the permission from sites that send those. Action buttons of the type `view` become links. The other types are left out, because they make the browser send requests to other systems.

The emoji short codes come from [gemoji](https://github.com/github/gemoji) (MIT licence, Copyright (c) 2019 GitHub, Inc.), as in ntfy.

### Topics

To add or remove topics, open Notifications in Settings and find "Topics". The den reconnects automatically. A topic is only added when ntfy answers and lets the den read it. The list is in the table `followed_topics` of the database.

`NTFY_TOPICS` is only the start. The den takes it over once, when it has no list of its own yet. From then on, or from the first topic that you add in the app, it doesn't look at the variable again: changing or removing it does nothing.

"Send test message" writes to the topic with the token of the den. A token that can only read is the better choice, and then the app shows how another app sends to the topic instead.

A [home den](home-den.md) follows no topics, because the main den does that already.

Two other places for the list were rejected:

- **The config repo.** Each change would be a commit and a restart of the den, and a den without GitHub couldn't change anything. The switches for notifications, the devices and the inbox are in the database too, so all of them come back together from one backup. A den that starts without a backup begins with `NTFY_TOPICS`.
- **Both, with the variable always counting.** Then the app couldn't remove a topic that is in the variable, and would have to explain why. Taking over only what changes in it would delete or bring back topics that nobody has touched in the app.

### Sending to devices

The first start writes a key pair to `vapid.json` in `DEN_DATA`. Every subscription is tied to that pair, so include the file in your backups. A second den can use the same pair: copy the file to its `DEN_DATA` before its first start.

Messages wait in a queue on disk. The den keeps trying for one day, or for three days if the message is critical. A message says what its entry says at the moment of sending, and is dropped if someone has read the entry or switched off its source in the meantime. Each device has its own turn, so a push service that does not answer delays no other device. When the push service answers that a subscription has ended, the den sends nothing more to that device. It stays in the list, or its owner would never learn that it hears nothing, until someone removes it or turns notifications on again there.

The den sends requests to an address that a browser names. So that nobody can point it at the home network, `endpoint.ts` allows only the push services of Google, Mozilla, Microsoft and Apple. If a browser moves to a new one, add it there.

### Requests

| Request                                                 | What it does                                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/notifications?source=&unread&before=&inbox=1` | Request up to 50 messages. Use `inbox=1` to hide dismissed messages. Omit it for history. Pass `next` as `before` for the next page. |
| `GET /api/notifications/one?id=`                        | One `Notification`                                                                                                                   |
| `POST /api/notifications/read`                          | `{ ids }`, marks entries as read                                                                                                     |
| `POST /api/notifications/read-all`                      | Send `{ source? }` to mark all messages or those from one source as read.                                                            |
| `POST /api/notifications/dismiss`                       | Send `{ id }` to mark a message as read and dismiss it from the Inbox.                                                               |
| `POST /api/notifications/clear`                         | Send `{}` to mark all messages as read and dismiss them, including unloaded pages.                                                   |
| `GET /api/notifications/sources`                        | Every `NotificationSource`                                                                                                           |
| `POST /api/notifications/sources`                       | `{ id, push }`, answers with every `NotificationSource`                                                                              |
| `GET /api/notifications/topics`                         | `TopicSettings`                                                                                                                      |
| `POST /api/notifications/topics`                        | `{ name }`, follows a topic if ntfy allows it, and answers with the `TopicSettings`                                                  |
| `POST /api/notifications/topics/remove`                 | `{ name }`, answers with the `TopicSettings`                                                                                         |
| `POST /api/notifications/topics/test`                   | `{ name }`, sends a message to the topic. `{ isSent: false }` when the token can only read                                           |
| `GET /api/notifications/key`                            | `{ key }`, the `applicationServerKey` for the browser                                                                                |
| `GET /api/notifications/devices`                        | Every `PushDevice`                                                                                                                   |
| `POST /api/notifications/devices`                       | A `NewDevice`, adds or refreshes it and answers with the `PushDevice`                                                                |
| `POST /api/notifications/devices/change`                | `{ id, name?, push? }`, answers with the `PushDevice`                                                                                |
| `POST /api/notifications/devices/remove`                | `{ id }`                                                                                                                             |
| `POST /api/notifications/devices/test`                  | `{ id }`, sends a test message now and fails if it can't                                                                             |

Requests without an answer return status 204.

The live state includes `notifications: { unread, revision, diskIsFull? }`. The Inbox badge uses `unread`. Each update increments `revision` so Inbox and Activity reload their visible pages.

A browser finds itself in the list of devices with `deviceId(subscription.endpoint)`. If it has a subscription but is not in the list, someone removed it from another device, so its notifications are off. It also remembers its last id, because a browser can forget a subscription that has ended.

A browser can replace its subscription by itself. The service worker then tells the den which device the new one continues. Some browsers do not say which subscription they replaced, so the page keeps the id in a cache where the service worker finds it. The den refuses if the device was removed from the list. Only a person can add it again.

### In the service worker

`src/web/service-worker.ts` calls `listenForPush()` from `push-worker.ts` while it starts. A tap opens the address that the sender chose, or `/notifications/<id>`. It uses a window that is already open, or opens a new one. This also works without the den, because the app itself is on the device. The icons are `/icons/icon-192.png` and `/icons/badge-96.png`.

## The database

`DEN_DATA` holds `snakeden.sqlite`. SQLite spreads a live database over several files, so a copy taken while the den runs can be broken. The den therefore writes `backup/snakeden.sqlite` once a day, as one complete file. Point your backups at that file, at `vapid.json` and at [`den-key.json`](machines.md#a-lost-key-of-the-den). To restore it, stop the den, delete the files in `DEN_DATA` whose names start with `snakeden.sqlite`, copy the backup to `snakeden.sqlite`, give the copy to the user of the den with `chown 1000:1000 snakeden.sqlite`, and start the den. A `vapid.json` that you copy needs the same owner. [Passkeys](#passkeys) and keys for the command line that you have removed since the backup are back then, so look at both lists in Settings.

If `snakeden.sqlite` is missing or empty when the den starts, it copies the backup by itself and says so in its log. A new database would soon replace the last good backup. To begin with an empty database, delete the folder `backup` too.

The den also starts and changes apps while the disk is full. If SQLite then has no space for the file through which programs share a database, the den opens the database for itself alone, and other programs can't read it until the next start. An operation that couldn't be saved is saved again every ten seconds. Only a new version that changes the tables needs space to start.

When a new version changes the tables, it first writes `backup/snakeden-before-update.sqlite`. That file stays until another version changes the tables again. An older version of SnakeDen refuses a database that a newer one has changed. To go back to it:

1. Stop the den.
2. Delete the files in `DEN_DATA` whose names start with `snakeden.sqlite`.
3. Copy `backup/snakeden-before-update.sqlite` to `snakeden.sqlite`.
4. Give the copy to the user of the den: `chown 1000:1000 snakeden.sqlite`. Otherwise it belongs to root, and the den can't start.
5. If the den uses ntfy, check that `NTFY_TOPICS` names the topics to follow. Older versions without topic management in Settings require this variable at startup.
6. Start the older version.

The history and the notifications from after the update are lost. The daily backup may already have the new tables, so it does not help here.

To change the tables, add an entry to the end of `migrations` in `src/core/database.ts`.

## The image of the den

`bun run build` writes the server and the app to `dist`, and `bun start` runs them with the settings above. The `Dockerfile` puts the same files into an image, together with the [program for the machines](machines.md#updating-the-agent). The build also collects the licences of the packages that it used in `dist/licenses.txt`, because most of them must be in every copy. If you copy code or data from elsewhere into the sources, add its licence in `scripts/licenses.ts`. Every commit on `main` gets one at `ghcr.io/juandelpueblo/snakeden`, tagged with the full commit id. There is no `latest` tag, so a server always runs a version that someone chose. The file system can be read-only.

## Fewer concepts than the tools underneath

The tools under SnakeDen split things into many categories. SnakeDen merges them, and drivers do that work.

| Underneath                            | In SnakeDen                |
| ------------------------------------- | -------------------------- |
| Compose projects, containers and jobs | Apps                       |
| Commits and files in the config repo  | Config changes             |
| Timers and scheduled jobs             | Automations                |
| Datasets, subvolumes and folders      | The space that an app uses |
| Snapshots of apps with their version  | Earlier states             |

The interface uses the words on the right for these things.

## Decisions

- **One event stream instead of polling.** One stream keeps every screen and every device equal, and a phone only has to restore one connection.
- **Whole keys instead of patches.** The state of a homelab is small. Sending a complete list is simpler than patching, and a missed message cannot leave a wrong value behind.
- **No workflow engine.** Operations are ordinary functions that report their steps. Queues and resumable jobs would solve problems that a handful of machines do not have.
