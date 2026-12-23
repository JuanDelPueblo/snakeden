# Automations

An automation is something that an app does now and then, such as a clean-up at night. It can also be a build: the machine makes an image from the code of a project that nobody offers as a finished image.

All of them are in [the config repo](config-repo.md), in the `app.toml` of their app. You can add them in SnakeDen or write them yourself. The machine runs them, so they also run while SnakeDen is away.

## Add an automation

1. Open Automations, or the page of an app, and choose "Add automation".
2. Choose the app, and give the automation a name.
3. Write the command as you would type it in a terminal of the app, with pipes and variables if you need them. If the app has several parts, choose the one that has the program.
4. Choose when to run: on a schedule, when a project has a new version, or only by hand.
5. Choose "Add automation". SnakeDen saves it to Git with one commit. The app keeps running.
6. Choose "Run now", and look at the log. A mistake in a command shows only there.

"Changes in Git" shows the lines that the commit changes.

The command runs in the container of the app, as the user of that container. Some commands need another one. For `occ` of Nextcloud, for example, write `www-data` under "User".

Everyone with access to the config repo can read the command, so don't write a password into it. Use a variable that the app has, such as `$DB_PASSWORD`. To give the app a new one, add a secret in the settings of the app and name it under `environment` in its `compose.yaml`.

### Use another image

Some work needs a program that the app doesn't have, or the app has no shell. Turn on "Use another image" under "More options", and write the image with its version. Each run then gets a new container from that image. It has the folders, networks, secrets, environment and user of the part that you choose, so it finds the data in the same places and can reach the app and its database. It also runs while that part is down. SnakeDen keeps the exact image in `compose.yaml`, and Renovate updates it like any other.

### Schedules

Times are in the time zone of the machine. The form shows the next run by the clock of your device.

- "Every month" on day 29, 30 or 31 skips the months without that day.
- When the clocks go forward, a time that doesn't exist on that day comes later by the same step: 02:30 runs at 03:30. When they go back, a time that comes twice runs once. "Every hour" runs in each of the two hours.
- "Custom (cron)" takes the five fields of cron: minute, hour, day, month, weekday.
- If the app is being updated at that time, the run waits for up to an hour. A time at which the machine was off is left out.

### New versions of a project

The machine looks every 15 minutes. "Each new version" counts tags such as `v1.4.0`, and only a higher one starts the automation. "Each change on a branch" counts every new commit. What the project has when you add the automation doesn't start it. The project has to be public, and any Git server works.

## Edit, turn off and remove

The menu with the three dots on the page Automations has all three.

- **Edit** also works for automations that you wrote by hand. Comments and settings that the form doesn't know stay. If the form can't show the command, it leads to the settings of the app, where you can change the file. With another name, an automation keeps its last run and the log, unless its command changes at the same time.
- **Turn off** keeps the automation with its schedule, and it doesn't run by itself anymore. "Run now" still works.
- **Remove** takes it out of the files. Its last run and its log go too. For a build, choose the image that the app uses instead. The app restarts with that one.

Each of these is a commit too. Nothing changes while an automation of the app runs. Stop it or wait for its end. If Git has other changes for the app that aren't installed yet, install them first, because they would come along and may restart the app.

A home den can run automations, but can't change them. An app that isn't in Git has none.

## The page

The page Automations lists all of them, with the app and the machine that they belong to, how each one starts, and how the last run ended.

- "Run now" starts one, and "Stop" ends the run of now, with every program that it has started.
- "Show log" shows the last run, or what the run of now says. The machine keeps the last 2,000 lines of the last run. Values from `secrets.env` with five characters or more are replaced by dots.
- When a run fails that nobody has started here, you get a notification. One that somebody has stopped is no failure.
- When a command ends by itself, programs that it has left running in the background go on as a part of the app. "Stop" doesn't end them anymore.
- A run ends after six hours at most. Stopping the app ends it too.

In a terminal, [`snakeden jobs`, `snakeden run` and the logs](command-line.md) do the same.

## Write one yourself

A command that runs in the container of a service:

```toml
[[job]]
name = "Look for new files"
service = "nextcloud"
command = "php occ files:scan --all"
user = "www-data"
schedule = "0 2 * * *"
```

| Key           | Meaning                                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | What the page Automations calls it. Each one of an app needs another name.                                                                                      |
| `service`     | The service in `compose.yaml` whose container runs the command. Without `command`, a service that only starts for this, see below.                              |
| `command`     | What a shell in the container runs. Nothing replaces variables before that, so `$NAME` is the one of the container.                                             |
| `user`        | Optional, only with `command`. Who runs it in the container, as a name or as numbers such as `1000:1000`.                                                       |
| `schedule`    | Optional. The five fields of cron, in the time zone of the machine                                                                                              |
| `repo`, `ref` | Optional, in place of `schedule`. The address of a public project, and the name of a branch or `"newest tag"`. It then runs when the project has something new. |
| `enabled`     | Optional. `false` turns it off.                                                                                                                                 |

Without `schedule` and `repo`, it only runs when you start it.

### In a container of its own

Leave out `command`, and name a service with `profiles: ["job"]`. It doesn't start with the app, and each run gets a new container:

```yaml
clean:
  image: ghcr.io/example/photos:2.4.1
  command: clean-up
  profiles: ["job"]
```

```toml
[[job]]
name = "Clean up"
service = "clean"
schedule = "0 4 * * *"
```

"Use another image" in the form writes the same. It sets `entrypoint: ["sh", "-c"]`, so that the image doesn't take the command for options of its own program, and doubles each `$` in the command, because Docker Compose would replace `$NAME` itself.

## Build an image on the machine

Use this for a project without finished images. If you can, let GitHub Actions or another service build the image instead: a small server needs a lot of time for that, and the image is then in a registry when the server is gone.

The example builds an app named Notes.

1. Put the project into `home/notes/app.toml`:

   ```toml
   [[build]]
   name = "Build Notes"
   image = "local/notes"
   repo = "https://github.com/example/notes"
   ref = "newest tag"
   ```

2. Write the version to begin with into `home/notes/compose.yaml`, as the tag of the image:

   ```yaml
   services:
     notes:
       image: local/notes:v1.4.0
       restart: unless-stopped
       volumes:
         - ${APP_DATA}/data:/data
   ```

   For a branch, write the id of a commit, such as `local/notes:0a1b2c3d4e5f`.

3. Commit, and start the app in SnakeDen.

The page of the app shows "Building v1.4.0", and then the app starts. The first build of a large project can take an hour.

From then on, the machine looks for a new version every 15 minutes and builds it. Only a higher version counts, or a later commit of the branch. So nothing happens when a project takes a version back. SnakeDen then shows it as an update of the app, like any other. If you accept it, SnakeDen writes the new version into `compose.yaml`, and the machine installs it. With `updates = "auto"`, SnakeDen does that by itself. A version that doesn't work goes back, in Git too, and "Undo" works as well.

If `renovate.json` wasn't written by SnakeDen, add this rule to `packageRules`. Renovate would look for these images on Docker Hub otherwise:

```json
{ "matchPackageNames": ["local/**"], "enabled": false }
```

### Settings of a build

| Key          | Meaning                                                                                                                                                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`       | What the page Automations calls it                                                                                                                                                                                                                                  |
| `image`      | `local/` and the name of the app. For a second image, add a name of your own, such as `local/notes/worker`.                                                                                                                                                         |
| `repo`       | The address of the project, with `https://` and without a password. Any Git server works.                                                                                                                                                                           |
| `ref`        | The name of a branch, or `"newest tag"`. Only tags that are versions count, such as `v1.4.0` or `2.1`, and the highest one is the newest. `v2.0.0-beta` isn't one of them. A date such as `20260131` or `2026-01-31` counts when the project has no other versions. |
| `dockerfile` | Optional. Its path in the repo. Default `Dockerfile`.                                                                                                                                                                                                               |
| `context`    | Optional. The folder in the repo to build from. Default the whole repo.                                                                                                                                                                                             |
| `schedule`   | Optional. When to look for a new version, in place of every 15 minutes                                                                                                                                                                                              |
| `enabled`    | Optional. `false` turns it off, and the machine doesn't look by itself.                                                                                                                                                                                             |
| `watch`      | Optional. With `false`, the machine only looks when you choose "Run now".                                                                                                                                                                                           |
| `token`      | Optional. The name of a value in `secrets.env` that opens a private repo                                                                                                                                                                                            |
| `secrets`    | Optional. Names of values in `secrets.env` that the Dockerfile asks for with `RUN --mount=type=secret,id=NAME`                                                                                                                                                      |
| `registries` | Optional. Registries whose sign-in the build may use for the images that the Dockerfile begins with, such as `["ghcr.io"]`. Each one needs a `[[registry]]` in [`machine.toml`](config-repo.md#machinetoml).                                                        |

Submodules and Git LFS don't work.

### A private repo

1. Create a token that can only read this one repo. On GitHub, that's a fine-grained token with Contents (read-only).
2. Add it to the secrets of the app, for example as `NOTES_CODE`.
3. Add `token = "NOTES_CODE"` to the build.

The app itself doesn't see the token, as long as its `compose.yaml` doesn't name it.

## What a build may do

A build runs code of the project on your machine. Only name projects that you trust as much as an app.

- It runs in a container of its own, without the images, the files and the socket of the machine's Docker. It can't reach the folders of other apps.
- It doesn't get the sign-ins of the machine to registries, except for those that `registries` names. The steps of a Dockerfile don't see these either.
- The builder itself needs more rights on the machine than an app does. The steps of a Dockerfile don't get them.
- It can't leave anything for the build of another project. Folders of `RUN --mount=type=cache` are empty at the beginning of each build.
- It has network, because nearly every build downloads something. Like any app, it can also reach what listens in your home network.
- It gets half of the memory of the machine, and at most 4 GB. Apps get eight times as much of a busy processor. It ends after 90 minutes, and one build runs at a time.
- It needs 4 GB of free space. The two newest images of a build stay, and also those that the app runs or can go back to. What helps the next build, such as downloads, takes 3 GB at most. When no app has a build anymore, the builder goes away with all of that.
- A build only starts for a repo that the config repo names, and only for its branch or its tags. A fork or a pull request can't start one.
- Docker never looks for a `local/` image in a registry. If one is missing, for example on a new machine, the machine builds the same version again.

## Troubleshooting

**"Exit code 127"**

The container doesn't have the program. Check the spelling, and whether you chose the right part of the app. If the app doesn't have it at all, use another image.

**"… has no shell, so no command can run in it"**

Some images hold nothing but their own program. Use another image.

**"… doesn't run now, and the command needs it"**

The part of the app that has the program is down. Look at the state of the app and its logs.

**"… isn't there, or it's private and the token for it doesn't work"**

Check the address in `repo`. For a private repo, create a new token and replace the old one in the secrets of the app.

**The build fails**

Open "Show log" on the page Automations. The last lines say which step of the Dockerfile went wrong. When the project has a new version, the machine tries that one. It tries the same one again only with a `schedule`, and once a day at most. To try it now, choose "Run now".

**A build is stopped without an error in its log**

It may have needed more memory than it got, or more than 90 minutes. Build the image with GitHub Actions instead.

**"… is the newest version, and its image is here already"**

There is nothing to build. A version that has the same name as before isn't built again, also when somebody has moved its tag.

**"The app has …, and the project only has … now"**

The project has removed the version that the app runs, or its branch has gone back. The app stays as it is. To go back too, write the older version into `compose.yaml`.

## Why it is built this way

- **A command runs in the container that runs already.** Many apps come with commands for exactly that, such as the `cron.php` of Nextcloud, and expect the files, the user and the settings of their own container. A copy of the service would need all of that again in `compose.yaml`, and each later change in two places. It would also start a second container of a large app each time. A container of its own is there for what the app can't do itself.
- **Automations change without a restart.** When a commit changes nothing but automations, the machine only replaces `app.toml` and `compose.yaml` and goes on. It compares the files itself, so this also holds for commits that you make by hand.
- **Off is a word in the file.** A list of what is off in SnakeDen would be gone with SnakeDen, and Git would say something else than the machine does.
- **Git says which version runs.** A build only makes an image. What the app runs is in `compose.yaml`, so the history, the checks and the way back are the same as for every app.
- **The version names the code.** From the tag of the image alone, the machine finds the commit and can build it again. That's why the image doesn't need a registry or a backup.
- **Questions instead of calls from outside.** The machine asks each repo for one name every 15 minutes. A webhook would need an address that the internet can reach.
- **A builder of its own.** The builder that is part of Docker sees all images of the machine, and has no limit for its memory.
