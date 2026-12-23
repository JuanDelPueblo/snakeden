# Automations

An automation is something that an app does once and then ends, such as a clean-up at night. It can also be a build: the machine makes an image from the code of a project that nobody offers as a finished image.

You write both into the `app.toml` of the app, in [the config repo](config-repo.md). The machine runs them itself, so they also run while SnakeDen is away.

## The page

The page Automations lists all of them, with the app and the machine that they belong to, how each one starts, and how the last run ended.

- "Run now" starts one, and "Stop" ends the run of now.
- "Show log" shows the last run, or what the run of now says. The machine keeps the last 2,000 lines of the last run. Values from `secrets.env` with five characters or more are replaced by dots.
- When a run fails that nobody has started here, you get a notification. One that somebody has stopped is no failure.

In a terminal, [`snakeden jobs`, `snakeden run` and the logs](command-line.md) do the same.

## Run something at a certain time

1. Add a service with `profiles: ["job"]` to the `compose.yaml` of the app. It then doesn't start with the app:

   ```yaml
   clean:
     image: ghcr.io/example/photos:2.4.1
     command: clean-up
     profiles: ["job"]
   ```

2. Add a job for it to `app.toml`:

   ```toml
   [[job]]
   name = "Clean up"
   service = "clean"
   schedule = "0 4 * * *"
   ```

3. Commit, and apply the change in SnakeDen.

`schedule` has the five fields of cron, in the time zone of the machine: minute, hour, day, month, weekday. Without it, the job runs only when you start it.

## Run something when a project has a new version

Give the job a `repo` and a `ref` in place of the `schedule`:

```toml
[[job]]
name = "Get the new word lists"
service = "word-lists"
repo = "https://github.com/example/word-lists"
ref = "main"
```

With the name of a branch, each new commit on it starts the job. With `ref = "newest tag"`, a higher version does. The machine looks every 15 minutes. What the repo has when the job is new doesn't start it. The repo has to be public.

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

- **Git says which version runs.** A build only makes an image. What the app runs is in `compose.yaml`, so the history, the checks and the way back are the same as for every app.
- **The version names the code.** From the tag of the image alone, the machine finds the commit and can build it again. That's why the image doesn't need a registry or a backup.
- **Questions instead of calls from outside.** The machine asks each repo for one name every 15 minutes. A webhook would need an address that the internet can reach.
- **A builder of its own.** The builder that is part of Docker sees all images of the machine, and has no limit for its memory.
