# The command line

`snakeden` is a program on every machine. It does on one machine what the web app does for all of them, and it works without the den: when the den is off, unreachable, or runs on the very machine that has a problem.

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

## Apps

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
| `snakeden run <app> <job>`         | Runs an automation now, and waits for its end                                            |
| `snakeden compose <app> <command>` | Runs Docker Compose with the files, secrets and variables of an app                      |

A change shows its steps. `Ctrl+C` leaves the command, but the change goes on. `snakeden status` shows whether it still runs.

If a new version doesn't work, the version before comes back with its data, and the command says why. Git still has the new version then. The den takes it back in Git too when the update began there.

`snakeden compose` needs neither the den nor the service of SnakeDen. Use it to look closer, or when nothing else works:

```bash
sudo snakeden compose photos ps
sudo snakeden compose photos exec database psql -U photos
```

SnakeDen doesn't know about changes that you make with it. The next update or restart of the app undoes them.

## Backups

| Command                                | What it does                                                                                                         |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `snakeden backups`                     | Shows each target with its last and its next backup, and what has none                                               |
| `snakeden backups <app>`               | Lists the backups of an app in all targets                                                                           |
| `snakeden backup [target]`             | Backs up everything that goes to a target now. With only one target, leave out its name.                             |
| `snakeden restore <app> <id>`          | Gives an app the data of a backup. `--then` also brings back the version of the app from that time.                  |
| `snakeden restore <app> <id> --anyway` | Does it although some files are missing in the backup. Without `--anyway`, the command says what is missing.         |
| `snakeden restore --all <target>`      | After a new installation: installs each app that Git has and that isn't there yet, with the data of its last backup. |

[Backups](backups.md) explains how to set them up. `snakeden undo <app>` takes a restore back.

## The machine

| Command                         | What it does                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `snakeden status`               | Shows whether the machine is connected, how many apps run, and what is being changed                                                    |
| `snakeden setup`                | Makes this the first machine, or brings it back after a new installation. [Setting up SnakeDen](setup.md) is the guide.                 |
| `snakeden machine`              | Asks Git, and shows what differs from `machine.toml`. Also shows the shares, the snapshots and the UPS.                                 |
| `snakeden apply`                | Shows the same and makes the changes. Look at `snakeden machine` first, because it doesn't ask.                                         |
| `snakeden changes`              | Lists the files of the system that somebody has [changed by hand](machines.md#what-somebody-has-changed-by-hand)                        |
| `snakeden vms`                  | Lists the VMs                                                                                                                           |
| `snakeden vm start <vm>`        | Starts a VM. `stop` shuts it down, and `restart` does both.                                                                             |
| `snakeden join <address> <key>` | Joins a den, with the key from "Add machine". `--key` asks for the [key for secrets](#the-key-for-secrets) that the machine had before. |
| `snakeden address <address>`    | Uses another address of the same den                                                                                                    |
| `snakeden repo`                 | Shows the address of the config repo                                                                                                    |
| `snakeden repo <address>`       | Uses another config repo. [Machines](machines.md#the-config-repo-of-a-machine) explains why only this command can do that.              |
| `snakeden key`                  | Shows the public key for secrets, which belongs into `.sops.yaml`                                                                       |
| `snakeden leave`                | Leaves the den, and deletes its passwords and keys, except the one for secrets. Apps and their data stay.                               |
| `snakeden version`              | Shows the version of the program                                                                                                        |

An app and a VM can have the same name. So `snakeden start` is only for apps, and `snakeden vm start` only for VMs.

### The key for secrets

Each machine has a key that opens its secrets in the config repo. `snakeden join` makes it, in the form of [age](https://age-encryption.org), and shows it once. Save it in your password manager.

When you install a machine anew, give it this key again. Put `--key` at the end of the command from "Add machine", and paste the key when it asks for it. Without it, the machine makes a new one, and you have to encrypt every secret of the machine again.

The key is in `/var/lib/snakeden/age.key`, which only root can read. SOPS can use it there:

```bash
sudo SOPS_AGE_KEY_FILE=/var/lib/snakeden/age.key sops decrypt secrets.env
```

## In scripts

Every command except `join`, `address`, `leave`, `version` and `compose` knows `--json`. The answer is then one line of JSON. With `snakeden logs`, it is one line for each line of the log.

| Exit code | Meaning                                                                      |
| --------- | ---------------------------------------------------------------------------- |
| 0         | It worked. With `snakeden status`, the machine is connected.                 |
| 1         | It failed. The reason is on the error output, or in `problem` with `--json`. |
| 2         | The command was wrong.                                                       |

`snakeden compose` ends with the exit code of Docker Compose.

Steps and warnings are on the error output too, so the output holds only the answer.

## How it works

The commands about apps, backups, VMs and `machine.toml` talk to the service of SnakeDen on the same machine, through the socket `/run/snakeden/agent.sock`. Only root can open it. The service treats them like requests from the den: the same checks, one change at a time for each app and VM, and none while the system itself is being updated. The den sees these changes too.

The code is in `src/agent/command` and `src/agent/local.ts`.
