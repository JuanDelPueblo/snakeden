# The command line

There are two ways to use SnakeDen in a terminal, with the same program:

- On a machine itself, `sudo snakeden` talks to that one machine. It works without the den: when the den is off, unreachable, or runs on the very machine that has a problem.
- On [another computer](#from-another-computer), `snakeden` talks to the den, which knows all machines. It needs a key that you allow in the app.

`snakeden --help` lists the commands of the one that you use, and `--help` after a command explains it.

## On a machine

Log in to the machine, for example with SSH, and run it as root:

```bash
sudo snakeden apps
```

```
APP       STATE          VERSION  MEMORY  DATA
photos    Running        2.4.1    812 MB  46 GB   Update in Git
traefik   Running        v3.7.1   61 MB   1.2 MB
wiki      Not installed
```

An app is called like its folder in the [config repo](config-repo.md).

### Apps

| Command                            | What it does                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------- |
| `snakeden apps`                    | Lists the apps of this machine                                                           |
| `snakeden start <app>`             | Starts an app                                                                            |
| `snakeden stop <app>`              | Stops an app. It stays stopped, also after a restart of the machine and after an update. |
| `snakeden restart <app>`           | Restarts an app                                                                          |
| `snakeden check`                   | Asks Git, and shows what it has that isn't installed                                     |
| `snakeden update <app>`            | Asks Git, and installs what it has for an app. It installs a new app too.                |
| `snakeden undo <app>`              | Lists the earlier states of an app                                                       |
| `snakeden undo <app> <id>`         | Goes back to one of them, with its version and its data                                  |
| `snakeden logs <app> [service]`    | Shows the last 200 lines. `-n 1000` shows more, and `-f` waits for new ones.             |
| `snakeden logs <app> --failed`     | Shows what the last version said that was taken back                                     |
| `snakeden logs <app> --job <job>`  | Shows what an automation said the last time                                              |
| `snakeden jobs`                    | Lists the automations, with their last and their next run                                |
| `snakeden run <app> <job>`         | Runs an automation now, and waits for its end. With `--stop`, it ends the run of now.    |
| `snakeden compose <app> <command>` | Runs Docker Compose with the files, secrets and variables of an app                      |

A change shows its steps. `Ctrl+C` leaves the command, but the change goes on. `snakeden status` shows whether it still runs.

If a new version doesn't work, the version before comes back with its data, and the command says why. Git still has the new version then. The den takes it back in Git too when the update began there.

`snakeden compose` needs neither the den nor the service of SnakeDen. Use it to look closer, or when nothing else works:

```bash
sudo snakeden compose photos ps
sudo snakeden compose photos exec database psql -U photos
```

SnakeDen doesn't know about changes that you make with it. The next update or restart of the app undoes them.

### Backups

| Command                                | What it does                                                                                                         |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `snakeden backups`                     | Shows each target with its last and its next backup, and what has none                                               |
| `snakeden backups <app>`               | Lists the backups of an app in all targets                                                                           |
| `snakeden backup [target]`             | Backs up everything that goes to a target now. With only one target, leave out its name.                             |
| `snakeden restore <app> <id>`          | Gives an app the data of a backup. `--then` also brings back the version of the app from that time.                  |
| `snakeden restore <app> <id> --anyway` | Does it although some files are missing in the backup. Without `--anyway`, the command says what is missing.         |
| `snakeden restore --all <target>`      | After a new installation: installs each app that Git has and that isn't there yet, with the data of its last backup. |

[Backups](backups.md) explains how to set them up. `snakeden undo <app>` takes a restore back.

### The machine

| Command                         | What it does                                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snakeden status`               | Shows whether the machine is connected, how many apps run, and what is being changed                                                                                              |
| `snakeden setup`                | Makes this the first machine, or brings it back after a new installation. [Setting up SnakeDen](setup.md) is the guide.                                                           |
| `snakeden machine`              | Asks Git, and shows what differs from `machine.toml`. Also shows the shares, the snapshots and the UPS.                                                                           |
| `snakeden apply`                | Shows the same and makes the changes. Look at `snakeden machine` first, because it doesn't ask.                                                                                   |
| `snakeden keep`                 | Keeps a change of SSH, the firewall or the network on Debian. Without it, [the change is undone after 5 minutes](debian.md#keep-a-change-of-ssh-the-firewall-or-the-network).     |
| `snakeden systems [id]`         | On Debian with Btrfs, lists the [older systems](debian.md#older-systems). With an ID, the machine uses that one from the next restart on.                                         |
| `snakeden check-disks`          | Says of each disk on USB whether it is good for [backups](backups.md#a-disk-that-you-plug-in). Nothing is written to them, and it also works before the machine has joined a den. |
| `snakeden vms`                  | Lists the VMs                                                                                                                                                                     |
| `snakeden vm start <vm>`        | Starts a VM. `stop` shuts it down, and `restart` does both.                                                                                                                       |
| `snakeden join <address> <key>` | Joins a den, with the key from "Add machine". `--key` asks for the [key for secrets](#the-key-for-secrets) that the machine had before.                                           |
| `snakeden join --again`         | Brings a machine back after Debian was [installed anew](debian.md#install-debian-anew-on-a-machine), with its keys from before.                                                   |
| `snakeden address <address>`    | Uses another address of the same den                                                                                                                                              |
| `snakeden dens`                 | Lists the dens that the machine trusts, and whether each is connected                                                                                                             |
| `snakeden repo`                 | Shows the address of the config repo                                                                                                                                              |
| `snakeden repo <address>`       | Uses another config repo. [Machines](machines.md#the-config-repo-of-a-machine) explains why only this command can do that.                                                        |
| `snakeden key`                  | Shows the public key for secrets, which belongs into `.sops.yaml`                                                                                                                 |
| `snakeden leave`                | Leaves the den, and deletes its passwords and keys, except the one for secrets. Apps and their data stay.                                                                         |
| `snakeden version`              | Shows the version of the program                                                                                                                                                  |

An app and a VM can have the same name. So `snakeden start` is only for apps, and `snakeden vm start` only for VMs.

#### The key for secrets

Each machine has a key that opens its secrets in the config repo. `snakeden join` makes it, in the form of [age](https://age-encryption.org), and shows it once. Save it in your password manager.

When you install a machine anew, give it this key again. Put `--key` at the end of the command from "Add machine", and paste the key when it asks for it. Without it, the machine makes a new one, and you have to encrypt every secret of the machine again. If you can still read the old disk, [copy the keys from there](debian.md#install-debian-anew-on-a-machine) instead.

The key is in `/var/lib/snakeden/age.key`, which only root can read. SOPS can use it there:

```bash
sudo SOPS_AGE_KEY_FILE=/var/lib/snakeden/age.key sops decrypt secrets.env
```

### In scripts

Every command except `join`, `address`, `leave`, `version` and `compose` knows `--json`. The answer is then one line of JSON. With `snakeden logs`, it is one line for each line of the log.

| Exit code | Meaning                                                                      |
| --------- | ---------------------------------------------------------------------------- |
| 0         | It worked. With `snakeden status`, the machine is connected.                 |
| 1         | It failed. The reason is on the error output, or in `problem` with `--json`. |
| 2         | The command was wrong.                                                       |

`snakeden compose` ends with the exit code of Docker Compose.

Steps and warnings are on the error output too, so the output holds only the answer.

### How it works

The commands about apps, backups, VMs and `machine.toml` talk to the service of SnakeDen on the same machine, through the socket `/run/snakeden/agent.sock`. Only root can open it. The service treats them like requests from the den: the same checks, one change at a time for each app and VM, and none while the system itself is being updated. The den sees these changes too.

The code is in `src/agent/command` and `src/agent/local.ts`.

## From another computer

### Set it up

1. In Settings, open Access and select Command line. Run the installation command on your Linux computer as your regular user.
2. Run the second command, for example:

   ```bash
   snakeden login https://den.example.com
   ```

3. It shows an address with a code. Open it in a browser. The page names the computer and shows the same code.
4. Choose what the computer can do, and select "Allow computer".

| Right                 | What the computer can do                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Can only look         | See what the app shows, with the logs of apps, the list of backups and the history                                                                              |
| Can also make changes | Also start, stop, restart, update, undo and restore apps, start, stop and restart VMs, run automations and backups, let machines ask Git, and apply what it has |

A key opens nothing else. It can't change the settings or secrets of an app, add or remove machines, apps or places for backups, or do anything with other keys, the password or notifications. Use the app for that.

The logs of an app can hold anything that the app writes, also secrets. Keep that in mind before you give a key to a program.

The key is in `~/.config/snakeden/logins.json`, which only your user can read. `snakeden logout` removes it from the computer and from the den. If you have lost the computer, select "Remove key" in the app. A new password for the den ends all keys.

To get another right, log in again. The new key takes the place of the old one. A computer can be logged in to several dens. The last one counts, and `--den den.example.com` chooses another.

If you have a [home den](home-den.md), the program learns its address from the main den. When the main den doesn't answer within five seconds, the program asks the home den and says so. The same key works there.

A code works for 10 minutes. `--name` gives the computer another name than its own.

### Commands

An app is called `<machine>/<app>`, like in the address of its page. When only one machine has it, `<app>` is enough. VMs are called in the same way.

| Command                              | What it does                                                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `snakeden status`                    | Shows what this computer may do, and what needs attention                                                         |
| `snakeden machines`                  | Lists the machines                                                                                                |
| `snakeden apps [machine]`            | Lists the apps                                                                                                    |
| `snakeden logs <app> [part]`         | Shows the last 200 lines. `-n 1000` shows more, and `-f` waits for new ones.                                      |
| `snakeden jobs [automation]`         | Lists the automations, or shows the log of the last run of one                                                    |
| `snakeden vms [machine]`             | Lists the VMs                                                                                                     |
| `snakeden backups [machine]`         | Shows how the backups are, and what has none                                                                      |
| `snakeden backups <app>`             | Lists the backups of an app                                                                                       |
| `snakeden config [machine]`          | Shows what Git has that the machines don't have yet                                                               |
| `snakeden activity [app]`            | Lists the last changes, and which computer has made them. `--failed` shows only what failed, `-n 100` shows more. |
| `snakeden start <app>`               | Starts an app. `stop` and `restart` work in the same way.                                                         |
| `snakeden update <app>`              | Installs the new version of an app                                                                                |
| `snakeden undo <app>`                | Lists the earlier states of an app                                                                                |
| `snakeden undo <app> <id>`           | Goes back to one of them. Asks first.                                                                             |
| `snakeden run <automation>`          | Runs an automation now, and waits for its end. With `--stop`, it ends the run of now.                             |
| `snakeden vm start <vm>`             | Starts a VM. `stop` shuts it down, and `restart` does both.                                                       |
| `snakeden backup <machine>`          | Backs up a machine now. With several places, name one, for example `"home-server/Google Drive"`.                  |
| `snakeden restore <app> <id>`        | Gives an app the data of a backup. Asks first. `--then` and `--anyway` are the same as on a machine.              |
| `snakeden check [machine]`           | Lets the machines ask Git now, and shows what it has                                                              |
| `snakeden apply [machine]`           | Shows what Git has, asks, and makes the machine and its apps the same                                             |
| `snakeden login <address>`, `logout` | Gets a key, or removes it                                                                                         |
| `snakeden dens`                      | Lists the dens that this computer is logged in to                                                                 |

A change shows its steps and waits for the end. `Ctrl+C` leaves the command, but the change goes on.

On a machine, `sudo snakeden` keeps talking to the machine itself. Add `--den` with the address of a den that you have logged in to there, and the command goes to the den.

### For scripts and AI agents

Give a program a key of its own that can only look, unless it has to make changes. Log in as the user that the program runs as:

```bash
snakeden login https://den.example.com --name "Assistant"
```

`snakeden --help` tells a program all that it needs. With `--json`, the answer is one line of JSON, or one line for each line of a log. Names and dates are in the form that the app uses, and dates are ISO dates in UTC. A field that nobody knows is missing. Later versions can add fields, but don't change or remove any.

```bash
# What needs attention?
snakeden status --json | jq -r '.problems[].title'

# Which apps don't run?
snakeden apps --json | jq -r '.[] | select(.state != "running") | .id'

# What did an app say before it stopped?
snakeden logs home-server/photos -n 100 --json | jq -r .text

# What failed lately, and why?
snakeden activity --failed --json | jq -r '.[] | "\(.title): \(.problem)"'
```

| Command                                                                                                       | The answer with `--json`                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `status`                                                                                                      | `{ den, name, rights, machines, machinesOffline, apps, problems }`. `rights` is `look` or `change`. Each problem is `{ level, title, text?, since?, machine? }`, with `critical` or `warning` as `level`.                                                                                                          |
| `machines`                                                                                                    | A list of `{ id, name, state, offlineSince?, startedAt?, system?, apps, updateAvailable, restartNeeded, cpuUse?, memory? }`. `state` is `online`, `offline` or `unknown`, `cpuUse` goes from 0 to 1, and `memory` is `{ usedBytes, totalBytes }`.                                                                  |
| `apps`                                                                                                        | A list of `{ id, name, machine, state, busy, services, updateAvailable, updates, updatesItself, memoryBytes?, dataBytes?, problem? }`. `state` is `running`, `starting`, `stopped`, `partial`, `unhealthy` or `unknown`. Each service is `{ name, image, state }`, and each update `{ changes, major, problem? }`. |
| `logs`                                                                                                        | Lines of `{ at?, service, stream, text }`                                                                                                                                                                                                                                                                          |
| `jobs`                                                                                                        | A list of `{ id, name, app?, running, schedule?, off?, nextRunAt?, waitsFor?, built?, lastRun? }`. `waitsFor` is `{ repo, ref }`, `built` the version that a build has made last, and `lastRun` is `{ at, startedAt?, succeeded, stopped?, problem? }`. With an automation, it is a list of the lines of its log.  |
| `vms`                                                                                                         | A list of `{ id, name, machine, state, cpus, memoryBytes, startsWithMachine, problem? }`                                                                                                                                                                                                                           |
| `backups`                                                                                                     | A list of `{ machine, targets, without }`. Each target is `{ id, name, kind, busy, goodAt?, nextAt?, bytes?, problems }`, and `without` names what has no backup.                                                                                                                                                  |
| `backups <app>`, `restore <app>`                                                                              | A list of `{ id, target, at, bytes?, incomplete }`                                                                                                                                                                                                                                                                 |
| `config`, `check`                                                                                             | A list of `{ id, name, commit?, checkedAt?, changes, problem?, open? }`. Each change is `{ id, kind, title, details?, warning?, diff?, problem? }`, and `open` is what somebody has to do by hand.                                                                                                                 |
| `undo <app>`                                                                                                  | A list of `{ id, at, before, images }`                                                                                                                                                                                                                                                                             |
| `activity`                                                                                                    | A list of `{ id, title, action, target, status, steps, startedAt, finishedAt?, problem?, from?, automatic }`. `status` is `running`, `succeeded`, `failed`, `interrupted` or `stopped`, and `from` the name of the computer.                                                                                       |
| `start`, `stop`, `restart`, `update`, `undo <app> <id>`, `run`, `vm`, `backup`, `restore <app> <id>`, `apply` | One entry of `activity`. If there is nothing to do, `{ status, note }`.                                                                                                                                                                                                                                            |
| `login`                                                                                                       | `{ den, state, name, rights }`                                                                                                                                                                                                                                                                                     |
| `logout`                                                                                                      | `{ den, ended }`. `ended` is `false` when the den still has the key.                                                                                                                                                                                                                                               |
| `dens`                                                                                                        | A list of addresses                                                                                                                                                                                                                                                                                                |

When a command fails before it has an answer, it is `{ problem }`, a sentence for people.

| Exit code | Meaning                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------- |
| 0         | It worked                                                                                                |
| 1         | It failed, or somebody has said no to its question                                                       |
| 2         | The command was wrong, or it asks something and nobody can answer. Add `--yes` if that is what you want. |
| 3         | The den doesn't answer. If this happens in the middle of a change, the change may still go on.           |
| 4         | This computer isn't logged in, or its key doesn't allow this                                             |

Steps, warnings and questions are on the error output.

### Without Linux

The den has the program for Linux with glibc, on x64 and ARM. It takes about 80 MB to download. For a Mac or for Windows, build it with [Bun](https://bun.com) from this repository:

```bash
bun install
bun scripts/build-command.ts mac-arm64
```

The other names are `mac-x64`, `windows-x64` and `windows-arm64`. These builds haven't been tried on such a computer yet.

### How it works

Everything goes through the den over HTTPS, never to a machine directly. So there is one history, one change at a time for each app, and the same checks as in the app. The history names the computer. [Security](architecture.md#keys-for-the-command-line) explains the keys.

The code is in `src/command`. The den's side is in `src/core/keys.ts` and `src/features/command-line`.
