# How the agent runs apps

Each app is a Compose project from its folder in [the config repo](config-repo.md). The agent installs it, updates it, takes it back when it doesn't work, and tells how it is. This page explains how it does that, what it refuses, and why it was built this way. The code is in `src/agent/apps`, and `src/agent/docker` is the only folder that talks to Docker.

The agent has only fixed operations: deploy, start, stop, restart, remove, undo, restore data, run and stop a job, and read logs. A request names an app, and for a deploy also a commit. It never holds a command, a path or a file.

## Folders

Everything is in `/var/lib/snakeden`, which only root can open.

| Folder                 | What it holds                                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `repo.git`             | A bare copy of the config repo. It's only a copy, so the agent makes a new one when it's damaged.                       |
| `deployed/<app>`       | The files of the app as they are in Git. Paths with `./` in the Compose file begin here.                                |
| `apps/<app>`           | The data, `APP_DATA`                                                                                                    |
| `cache/<app>`          | What the app can make again, `APP_CACHE`                                                                                |
| `secrets/<app>`        | The decrypted files from `secrets/`, and `.env` with the values from `secrets.env`                                      |
| `snapshots/<app>/<id>` | The app at one moment: its data and its files from Git                                                                  |
| `traefik/<app>.yaml`   | The addresses of the app. Traefik watches this folder.                                                                  |
| `state/<app>.json`     | What is deployed, a change that isn't over, versions and builds that failed, the newest builds, and the last 30 results |
| `logs/<app>`           | What containers said before they were removed                                                                           |
| `builds`               | The code of projects whose images are built here, and the home folder of the builder                                    |
| `removed/<app>-<id>`   | The data of a removed app                                                                                               |

On btrfs, each folder in `apps` and `cache` is a subvolume, so a copy of it takes a moment and no space. On other file systems, such as ext4, the agent copies every file. A machine with [Debian](debian.md#btrfs-for-the-system-disk) can have either. ZFS on [TrueNAS](truenas.md) can share the blocks of such a copy with the original.

You can move data to `apps/<app>` before the first deploy. The agent makes a subvolume of an ordinary folder and keeps everything in it as it is, with owners and rights. A new folder gets [what the image has at that place, and the owner that its service needs](config-repo.md#composeyaml). Docker itself copies the files, through a container that never starts. The copy happens under another name next to the folder, so a kill leaves no folder with only half of the files. The agent never changes the content or the owner of a folder that is there.

## A deploy

The first part changes nothing. The app still runs, and any problem ends the deploy with a message.

1. Get the main branch from Git, and make sure that the commit is on it. After a force push, an old commit isn't.
2. Read the folder of the app and run the checks of the config repo, also against the other apps of this machine in the same commit.
3. Write the files next to the ones in use, and decrypt the secrets with the key of the machine.
4. Let Compose read its file with all variables, and check the result once more.
5. Make sure that no other container has the same name or port.
6. Build the images that begin with `local/`, unless they are there. For one [from a folder](#builds-from-a-folder-of-the-app), put the version of the new image into the files.
7. Sign in to the registries in `machine.toml` that the images need, and download the images.
8. Make sure that the disks in `needs` are there.

The second part is the change:

1. Write down what is about to happen.
2. Remove the containers of the app.
3. Make a snapshot of its data and files. A copy of the decrypted secrets waits in `secrets/<app>.before` until the change is over.
4. Put the new files and secrets in place, then the file for Traefik and the ports for the firewall. The firewall gets the ports of the machine that lead to this app, never the ones in its containers, because other apps have the same.
5. Start the app, and wait until it's healthy.
6. Write down that the new version has worked.
7. Delete old snapshots and images. The five newest snapshots stay for up to 14 days, and the newest one stays however old it is. The images of the version before stay too. When the disk gets full, more goes: see [below](#when-the-disk-gets-full).

When you stop an app in SnakeDen, an update still replaces its files, but the app remains stopped until you start it. An update also respects `docker stop` when all the long-running containers have stopped normally. Use `snakeden stop NAME` to persist your choice across restarts. With `restart: on-failure`, Docker cannot tell the agent whether a service stopped during shutdown or you stopped it separately.

### When the disk gets full

A full disk stops every app. So the agent looks at its start and every ten minutes how much room there is, and begins to clean when less than 12% and less than 60 GB are free. That is a bit earlier than the warning of the den, which comes with 10% and 50 GB.

1. It removes images that no app runs and that the last undo doesn't need.
2. It removes snapshots, the oldest first, until there is some room again. The newest one of each app always stays, with its image.

The history then says what is gone, such as "Removed 3 old snapshots on Home server, because its disk was almost full". The agent only writes that down when it's done, because a full disk has no room for a record. If there is nothing left to remove, the warning comes and a person has to look.

On btrfs, the agent asks `btrfs filesystem usage` instead of Linux. Btrfs keeps a part of the disk for its own records, and when that is full, nothing can be written, although `df` still shows free space. If `df` shows less, that counts, because btrfs also counts space that it can never use, for example on two disks with copies of each other that differ in size.

### When a version doesn't work

If anything fails in the second part, the agent removes the containers, puts back the snapshot, and starts the version before. The result says what failed, and how the app is now. The logs of the failed version stay.

Check **Update result** before you retry. The result identifies the failed version and reports whether the machine confirmed recovery. If the running version is unknown, check the app and its logs. Choose **Show details** to see which step failed. Open **Activity**, then **Changes** to review a past attempt.

To restore an earlier state, open **Earlier states** and check the machine, time and saved version in the confirmation. Going back replaces the app's data with the saved copy. You can undo the restore from the same list.

When a proposed version is on hold, **Apply version from Git** installs the version already in the configuration repository. The proposed version remains on hold.

The agent remembers the exact content of the folder that failed. It doesn't install that again by itself, only when a person asks for it. A new app that doesn't work is taken away again. Data that was there before it stays.

If even going back fails, for example because the disk is full, the snapshot stays, the app has a `problem` in the report, and the agent tries again every 10 minutes.

### When the agent or the machine stops in the middle

What the agent has written down says how far it got. When it starts again, it ends the change before it takes any request:

| Written down | What it means                                       | What the agent does                   |
| ------------ | --------------------------------------------------- | ------------------------------------- |
| `untouched`  | Everything is as before, but the app may not run    | Starts the version before             |
| `switching`  | The snapshot is complete, the rest can be half done | Puts the snapshot back, and starts it |
| `proven`     | The new version passed its checks                   | Rechecks the app and finishes cleanup |
| `removing`   | A person has removed the app                        | Goes on with it                       |

If the agent stops again, it repeats the interrupted step. Once the new version has passed its checks, the app may have saved new data. The agent keeps that version and reports any new health check failure instead of restoring an older snapshot. If you stopped the app, the agent leaves it stopped.

If an app fails to start, check its reported error. For example, Docker can try to bind a port before the machine has its network address. The agent checks for failed starts at boot and when Docker reconnects, including services with `restart: always` or `restart: unless-stopped`. If the start still fails, the agent retries every 10 minutes. If a required disk is missing, the agent waits for it to return.

When Docker reconnects, the agent checks installed services again. Docker starts services with `restart: always` or `restart: unless-stopped` before the agent can check their disks. For apps that depend on mounted filesystems, [list each required mount](config-repo.md#apptoml) and set `restart: on-failure` on the long-running services. After a reboot or a Docker restart, the agent starts them only when their filesystems are mounted. Docker still retries a service that exits with an error.

The agent removes containers when you stop an app. Otherwise, Docker could restart a partially updated app at boot.

### An install

An [install](installing.md) in the app is a deploy of a folder that the den has added to Git a moment before. The machine encrypts its passwords before that, for a folder that Git doesn't have yet.

## Data from a backup

The backups can hand the engine a folder with other data, and the commit of the version that belongs to it. The engine then does the same as for a deploy, with this data in the place of the app's: a snapshot first, the way back when the app doesn't work with it, and an undo later. The version that was left doesn't count as failed.

When the app isn't on the machine, it's deployed with this data. Data that was in its folder moves to `removed`.

## Jobs

A job runs a command in a container of the app that runs already, or has a service with a container of its own. Other changes to the app wait until somebody asks again after its end, and a job ends after six hours at most. Stopping the app ends its job. The last lines of a job stay as a log, without the values of `secrets.env`.

`docker exec` starts a command in a container, but Docker can't end it: when its client goes away, the command goes on. So `src/agent/docker/exec.ts` ends it as root, among the processes of the machine:

- Each run has an id of its own, which is in the environment of the shell around the command. That shell stays until the command ends, because some programs overwrite or empty their environment.
- What carries the id belongs to the run, and so does everything that comes from it: children, and whoever is in a session that one of them has begun. The agent remembers each process that it has found, because nothing leads to some of them once their parents are gone.
- It knows a process by its number and its start, and looks again before each signal. So it never ends another one that got the same number.
- Each one gets SIGTERM once, and SIGKILL after ten seconds. One that waits in Linux itself, such as for a network folder that is gone, ends only after that. The app and the other apps don't wait for it, and its number is in the log.
- The client of `docker exec` can end before the command, for example when Docker restarts. If the shell around the command is still there then, the agent ends the run and says that the connection was lost.

The state of the app names the run until it's over. "Stop", the limit of six hours and the next start of the agent end only a run that is still there. What a command leaves running after its own end belongs to the app, for example a daemon that it has restarted.

A commit can change nothing but jobs. `differOnlyInAutomations` in `src/config/change-automations.ts` finds that out from the files of both versions. The agent then checks the new version and downloads its images as always, but replaces only `app.toml` and `compose.yaml` and writes down the new version. The app isn't stopped, and there is no snapshot, because nothing touches its data. A kill in between leaves files of both versions next to each other. That does no harm: only what is written down says which jobs run, and the next try writes the files again.

A [build](automations.md#build-an-image-on-the-machine) is a job too. `src/agent/apps/builds.ts` gets the code, and `src/agent/docker/builder.ts` runs BuildKit in a container with limits:

1. `git ls-remote` tells the newest commit of the branch, or the highest tag. That is all that a look every 15 minutes costs. The result is written down when a build has ended, so one that fails isn't repeated until there is something newer, and one that a kill has interrupted begins again.
2. The agent fetches only that branch or the tags into `builds/<app>.<build>.git`, and writes the files of the commit into an empty folder. A context or a Dockerfile that is a link to somewhere else is refused, because the file would end up in the image.
3. BuildKit builds the image and gives it to Docker. Its container stops after that, and after a kill as soon as the agent runs again.
4. The report names the newest version of each project, and says when Git has a newer one all the same, for example a beta. The den compares it with the images in `compose.yaml` and shows it as an update.

Files of a project never start a program on the machine:

- Git works on the agent's own copy and never inside the files of the project. A folder can look like a repo whose settings name a program, and Git would start it as root.
- `docker buildx` runs on the machine too, and usually asks Git about the code. The agent turns that off. In case a new version of buildx asks all the same, its home folder has a setting with which Git refuses such a folder. Variables aren't enough, because buildx removes them.
- Rules next to the Dockerfile, such as `Dockerfile.rego`, are turned off as well. buildx would read them on the machine.

`docker buildx` has a home folder of its own, so it doesn't see root's sign-ins to registries. For each build, the agent writes only those there that `registries` names.

BuildKit runs in a container with a limit for its memory, which `docker container update` sets before each build. All its programs get the highest `oom_score_adj` there is, so Linux ends them before anything else when the whole machine runs out of memory. Steps of a Dockerfile begin with the number of the program that starts them. The container has no swap: a build would fill it, and apps need it while one runs. When a build fails, Docker knows whether Linux has ended something in the container, and then the result says that the memory wasn't enough.

An image that is missing is built again before the app starts. If that fails, the agent tries it once a day, or when a person starts the app.

The tag of the image is the tag in Git. For a branch, it's the date and the first twelve characters of the commit, such as `20261223-0a1b2c3d4e5f`. A deploy, an undo and a start build an image again when it's missing, from the commit that its tag names. This commit has to be on the branch: GitHub also shows the commits of forks under the address of a project.

### Builds from a folder of the app

A `[[build]]` with `folder` takes the same path, with other answers to three questions. `src/agent/apps/recipes.ts` has them.

**When is there something to build?** The agent knows what an image is made from by one name: a hash of Git's name for the folder and of the settings of the build that say something about the image. After each look at the config repo, it compares that with the last build. That costs nothing, because the copy of the config repo is here already. While Git has other settings for the build that nobody has installed yet, the last folder that was built with the installed ones counts, because a new one can need the new settings. The schedule starts a build too. The build has `--no-cache`, because the cache would bring back the packages of last week. Otherwise, the agent takes the folder from the newest commit, also when the app itself waits for somebody.

A commit that only changes the folder isn't a change of the app, so nothing waits under "Config changes". The new image is what comes to the app. If the app also mounts something from the folder, the change does count.

**Is the image a new one?** The folder can't tell, and neither can the id of the image, because each build has other times in it. So `src/agent/docker/contents.ts` reads all files of both images, as `docker export` writes them, and compares the kind, the owner, the rights and the content of each one. It leaves out files that differ after every build, such as logs. Its list names what single programs write, and never a whole folder such as `.cache`, where Playwright puts browsers: an update that brings nothing is better than one that nobody hears of. Labels don't count either, because many images only have the day of their build there. The lists of packages of dpkg and apk are among the files, so a new version of a package is always seen, and the log names it. When nothing is new, the agent removes the image. [When an image counts as new](automations.md#when-an-image-counts-as-new) has the list for users.

Other ways would have been worse. A comparison of packages alone misses programs that a Dockerfile downloads itself. Ids of layers differ each time, unless every file of a build gets the same time, and many programs write times into files too.

**What if the image is gone?** The same version can't be built again, and to give another image the same name would be a lie. So the agent builds one with a new name, before a deploy, a restore or a start. The name is the day and a number, and always higher than all that the machine knows. An image that is here already does too, when its label `io.snakeden.made-from` says that it was made from the same, and the app hasn't failed with it. Once the app runs, `src/agent/apps/stand-ins.ts` remembers that this image stands in for the one in Git:

- The agent puts the new name into the deployed `compose.yaml`. It also writes the same change as a folder into its copy of the config repo, and takes that folder for the one in Git. So nothing seems to differ, and the deployed version has the name that Git will give it.
- The report has `renewed`: the image in Git, and the one that runs. The den writes it into Git with one commit (`src/features/apps/renewed.ts`), also for an app with `updates = "ask"`. A restore doesn't wait for that. If GitHub doesn't answer, the den tries again after ten minutes, and the app runs meanwhile. The page of the app says so, and after three tries there is an alert.
- As soon as Git names this image or a newer one, the agent forgets about it.

When a person wants to install an older version from Git whose image is gone, although the machine has a newer one, the agent refuses that and names the newer one. An undo needs none of this, because the images of all snapshots stay. When somebody has removed one, the report leaves out that snapshot, so nobody is offered to go back to it.

### Who waits for a build, and who can end it

One build runs at a time. An automation that has to wait for another build isn't a change of its app yet, so anything else can happen to the app. The schedules only start one when it's its turn.

A deploy, a restore or a start can need an image too. It goes on after the build, so the app is busy that long. The report names such a build as `building`, and the den shows it as an automation that runs. "Stop" ends each build within seconds, whoever has started it, and so what waits for it. The app is then as it was before. An app that had to start by itself isn't tried again for a day, unless somebody starts it.

While a build runs, the agent looks four times a second how much room the disk has. With less than 1 GB, it ends the build and removes the builder with all that it has kept, before the apps have no room anymore.

## Undo

Each snapshot in the report is a moment before an update, an undo or a restore. An undo makes a snapshot of now first, so it can be undone too. After that, it takes the same steps as a deploy, with the files of the snapshot instead of the ones in Git. The agent decrypts the secrets of that version before it stops the app, which needs no internet. The version that was left counts as one that failed, or the next automatic update would bring it back.

## When an app is healthy

The app has five minutes until all of this is true. While a health check says that the app is still starting, it has 30.

- Every service runs. One without a health check has to run for ten seconds.
- A service with `restart: "no"`, or one that another service waits for the end of, may also have ended without an error.
- Health checks pass, where the Compose file or the image has them.
- Traefik answers for each address that leads to the app. A login page counts. Traefik's own 404, 502, 503 and 504 don't. If Traefik doesn't run, nobody asks it.

A service that ends again and again for 90 seconds won't get better, so the agent stops waiting. It doesn't judge the certificate.

Some programs answer with the same 404 as Traefik. The agent then asks the app directly. If it says the same, the address works.

## What the agent refuses

The [checks of the config repo](config-repo.md#checks) run again on the machine. They keep an app inside its containers: it can't run a program on the machine, use a disk, or mount what belongs to others, unless `machine.toml` allows it. The agent also refuses:

| What                                                            | Why                                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| An image that declares a volume, when nothing is mounted there  | Docker would keep the data in a volume without a name, which is in no snapshot        |
| A file system that is mounted in the data, or a subvolume in it | A snapshot doesn't have what is in it, so going back would delete it                  |
| A link that leads out of the folder of the app                  | It could show the app files of others                                                 |
| A link in the way to a folder that the app mounts from its data | A program that was broken into could put it there, and Docker would follow it as root |
| A folder in Git with more than 500 files or 20 MB               | An app is a few text files, so this is a mistake                                      |
| A new app whose name has containers that aren't from SnakeDen   | The agent would remove them                                                           |
| Less than 1 GB of free space                                    | A full disk breaks more than this app                                                 |
| A second change of the same app                                 | Different apps can change at the same time                                            |

A mistake shows before anybody presses "Install". The agent compares each app with Git after a new commit, and runs all the checks for that. An app that it would refuse gets an alert, with the file and the line (`src/drivers/agent/git-alerts.ts`). Alert and refusal come from the same checks, so they can't say different things. Two kinds of mistakes have no alert of their own, because something else has to be corrected: a secret for the key of the machine while Git doesn't have that key, and a middleware that is missing while the file of another app can't be read. With more than five apps, one alert speaks for all.

`src/agent/mistakes.ts` runs the checks over the whole folder of the machine too. That finds what belongs to no app, and mistakes in apps that have nothing new. Only a mistake in `machine.toml` that keeps the machine from taking it over gets an alert. The rest are notes on the page of the changes. A message never repeats a value from an encrypted file or from `.sops.yaml`, nor a name that could be a part of a secret. It gives the line.

## Secrets

- The token for the config repo is in a file that only root can read. Git gets it from a small script, only for the host of the repo.
- Values go to Compose through a file, and never through a command.
- Messages never show a value from `secrets.env`. Values with fewer than five characters are an exception, because they are also part of ordinary words. Use longer ones.
- The sign-ins for registries are in `/root/.docker/config.json`. The agent changes only the ones that it wrote. An undo uses the passwords that Git has now.
- Logs of containers are shown as they are.

## The networks `proxy` and `den`

The agent makes both with fixed addresses, so that Traefik can have one of its own. It makes `den` only for apps that use it, which are [Traefik and SnakeDen](config-repo.md#the-network-den). If a network has other addresses, the agent makes it anew the next time that it starts an app and no container uses it.

## Tests

`bun test src/agent/apps src/agent/docker` needs no Docker. It plays one in memory, and stops the engine for good at every step of every change.

The tests with a real Docker need root rights, `sops`, `age` and `btrfs-progs`:

```bash
sudo env "PATH=$PATH" DOCKER_TEST=1 bun test src/agent/apps/docker.test.ts
```

They install real apps, let updates fail, and kill the process of the agent at many points. Everything that they make in Docker has a name with `dentest-`, except for the networks `proxy` and `den`. With `RESTART_DOCKER="systemctl restart docker"`, they also restart Docker in the middle of a change. Don't do that on a computer whose containers you need.

`src/agent/apps/foreign-firewall.test.ts` tests the firewall for apps, with `DOCKER_TEST=foreign-firewall`. It starts a Docker of its own and plays a visitor from the internet and another machine in Tailscale.

## Why it is built this way

- **No decrypted secret in a snapshot.** A snapshot stays for weeks, and the encrypted files in it are enough. Only while a change goes on, the agent keeps the decrypted ones too, so the way back from a failed update doesn't depend on the key. The agent removes the secrets from snapshots that an older version has made.
- **One snapshot for data and files.** A database that a new version has changed is worth nothing to the old version. So all of it goes back together, in the same way for a failed update and for an undo.
- **The snapshot is made while the app is stopped.** A copy of a running database can be broken. The app is away for some seconds during each update.
- **`docker compose` for changes, the API of Docker for reading.** Compose knows best how to start its own files. The API says how things are, and tells at once when something changes.
- **Whatever was interrupted goes back.** To go on would need to know how far the new version got with the data. The snapshot is known to be right.
- **Traefik is asked from the machine itself.** An app can run and still not be reachable. The request doesn't depend on DNS or on the internet.
