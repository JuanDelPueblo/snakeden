# Machines

A server in SnakeDen runs [SnakeDen's system](system-image.md), [Debian](debian.md) or [TrueNAS](truenas.md), and joins the den with one pasted command. After that, a program on it, the agent, reports the state of the machine to the den and does what needs rights on the machine, such as installing a system update. This page explains the protocol between the two, what an attacker could do, and why it was built this way.

## The pieces

| Piece                      | What it does                                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `src/agent`                | The program that runs on a machine, as root, under systemd. `protocol.ts` is shared with the den.        |
| `src/agent/apps`           | The part that installs, updates and undoes apps, and finishes what a power failure has interrupted       |
| `src/agent/machine`        | The part that makes the machine what its `machine.toml` says: users, pools, shares, UPS, network and VMs |
| `src/agent/backups`        | The part that makes [backups](backups.md) and restores them                                              |
| `src/agent/docker`         | The only code that speaks with Docker                                                                    |
| `src/agent/command`        | The [command line](command-line.md)                                                                      |
| `src/agent/setup`          | [`snakeden setup`](#the-first-machine), which makes the first machine with its den                       |
| `src/agent/install.sh`     | What the pasted command runs. It installs the agent.                                                     |
| `src/drivers/agent`        | The den's side: the connection, the keys, and one driver for each machine                                |
| `src/core/machine-list.ts` | `MachineList`, the one list of machines                                                                  |
| `src/core/machine-care.ts` | What the den can do with a machine, without knowing how. The sample system has a version of its own.     |
| `src/features/machines`    | The API and the screens                                                                                  |

## Joining

1. A person gives the machine a name. The den makes a one-time key of 32 random bytes, stores its SHA-256 hash with the name and an end 30 minutes later, and shows the command. The key itself is only in the reply. The command also has the den's public key.
2. The command downloads `install.sh` from the den and runs it with the key. The script stops with one sentence if the machine runs another system. Otherwise it downloads the agent for the processor to `/var/lib/snakeden/bin/snakeden` and runs `snakeden join`. If the program that came with the system has the right version, it downloads nothing.
3. The agent makes an Ed25519 key pair in `/var/lib/snakeden` and opens a WebSocket to the den. It sends the one-time key, its public key, and a signature that proves that it has the private half.
4. The den compares the hash, marks the key as used, stores the public key, and answers with a signature of its own. The agent checks it with the public key from the command, and never accepts another den from then on.
5. systemd starts the agent as `snakeden-agent.service`, now and after every start of the machine. The unit is part of the system image and does nothing until the machine has joined. On Debian, the agent writes it at this point.

If the answer in step 4 gets lost, the same command works again on the same machine: a used key still counts for the public key that used it, until its 30 minutes are over. It never works for another one.

### The first machine

"Add machine" needs a den, and a den needs a machine. [`snakeden setup`](setup.md) makes both at once. The code is in `src/agent/setup`:

| File                                         | What it does                                  |
| -------------------------------------------- | --------------------------------------------- |
| `answers.ts`, `questions.ts`                 | Every question, and the check of every answer |
| `github.ts`, `cloudflare.ts`, `tailscale.ts` | What setup asks the outside                   |
| `files.ts`, `traefik.ts`                     | The files for the config repo                 |
| `own-den.ts`                                 | The keys of the machine and its den           |
| `secrets.ts`, `renew.ts`                     | Tokens in the config repo that have ended     |
| `steps.ts`, `index.ts`                       | The steps in their order                      |

Setup has no memory of what it has done. Each step looks at what is there and does what is missing, so it can be interrupted anywhere. Only the answers are kept, in `/var/lib/snakeden/setup.env`, until everything is done.

The machine joins without a command:

1. Setup makes the key pair of the den and writes `den-key.json` into its data folder, before the den has ever run.
2. It makes the key pair of the machine, and writes `own-machine.json` next to it, with the id, the name and the public key of the machine.
3. It writes `state.json` for the agent, with the address and the public key of the den.
4. The agent starts and installs Traefik and the den like any other app, because it needs only Git for that.
5. When the den starts, it stores the machine that `own-machine.json` names, and deletes the file. Then the agent connects.

After a new installation, the same happens again. The den may still know the machine under its old key, and the note replaces it. That gives nobody a new way in: whoever can write into the data folder of the den has its private key and its database anyway.

This is a file and not a setting in Git, because a setting would stay there and could let an old key back in.

A new token for the config repo reaches the den only through that repo, and until then the den would tell the machine the old one again. So after setup has given one, the machine ignores the token that the den had before, and only that one. It remembers its hash for this. As soon as the den says any other token, the den decides again.

A machine whose den runs elsewhere needs a new command from "Set up again", as for any other new key.

`bun test src/agent/setup` runs all of this with a real den, the real service and real Git, and interrupts it at each point. Docker and the internet are pretended there. `bun scripts/setup-test.ts` does the same with a real Docker, Traefik, btrfs and a certificate authority, in namespaces of their own, and kills setup at each step. It needs root and deletes containers and folders in there, so run it only on a computer for tests. GitHub Actions runs it for every pull request.

### How the agent knows the system

`hostKind` in `src/agent/host.ts` tells what the agent runs on. It joins nowhere else.

| Kind        | How it's known                                                                                                                           | What the agent looks after                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `image`     | `/run/ostree-booted`, which Linux has while a system image runs, and `/usr/share/snakeden/release`, which only the image of SnakeDen has | The whole machine                             |
| `container` | `SNAKEDEN_HOST=container`, which the image from `agent/Containerfile` sets. It's the custom app for TrueNAS.                             | Apps                                          |
| `debian`    | systemd runs, `/etc/debian_version` exists, and it isn't TrueNAS                                                                         | Apps, and what `machine.toml` names of Debian |

### Next to another system

On `debian` and `container`, the system that is there looks after everything but the apps. The one exception is what `machine.toml` names on `debian`, which the agent compares with the machine. Everything that would touch the system has a stand-in, and `src/agent/main.ts` chooses between them:

| On the image                          | Elsewhere                                                                                                                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine/settings.ts`                 | In a container, `machine/foreign.ts` never changes or misses anything in `machine.toml`. On Debian, `machine/debian.ts` compares everything that `machine.toml` names, and `machine/debian-change.ts` changes it. |
| `bootc.ts`                            | `foreign-updater.ts` only tells when the system needs a restart. On Debian, `debian-updates.ts` also lists what `apt-get --simulate` would install, and installs it when somebody agrees.                         |
| `apps/firewall.ts` opens listed ports | `apps/foreign-firewall.ts` closes the published ports of its own apps that no `app.toml` opens                                                                                                                    |
| The units in the image                | `units.ts` writes the same ones on Debian. `container.ts` starts and stops the agent in a container, where no systemd runs.                                                                                       |
| Everything in `/var/lib/snakeden`     | The same on Debian. In a container, `SNAKEDEN_FOLDER` names a dataset, and the agent writes its path into the Compose file of Traefik                                                                             |

The report has the kind in `host`. The den offers system images only for `image`, and shares and VMs also for `debian`.

On Debian, a look must never change the machine. That is why it runs no `apt-get update` and turns off the cache files that apt would write. To compare the firewall, it loads the wanted rules into an empty network that ends with the command (`unshare --net`), because nft lists rules in other words than those of a file. The other table, of the machine, is only listed.

What a person changes on Debian stays: `repair` and `recover` do nothing there. SnakeDen's own system does the opposite, because its image is the only source of its settings. `machine/debian-change.ts` applies the differences, only after a person has agreed to them. Without this changer, `look` says `isOnlyShown`, and the app and the command line offer nothing to apply.

Everything that uses apt runs as `snakeden-apt.service`, which `systemd-run` starts. An update can restart the agent or Docker, and as a child of the agent dpkg would end halfway. Its output goes to a file, because a pipe would break when the agent ends. Before each installation, `dpkg --configure -a` finishes one that was interrupted.

Pools, snapshots, users, shares, the UPS and VMs use the same code on Debian and in SnakeDen's own system (`machine/shares.ts`, `machine/ups.ts`, `machine/vms.ts` and others). `machine/debian-parts.ts` adds what the image has already: it lists the packages of Debian that each part needs, and writes the units that put them in order. It looks at a part only when `machine.toml` has its setting, so a server that names only packages and SSH gets no other package, unit or change. The tests in `src/debian-changes.hosts.test.ts` compare the list of packages and files for that.

- ZFS comes from Debian's `contrib`, and DKMS builds its module for each kernel. A failed build doesn't stop an update, because dpkg would leave half of the packages unconfigured. `machine/debian-system.sh` then writes the last kernel with a module into the menu of GRUB as the default, and the updates page names the problem instead of offering a restart.
- ZFS opens the pools at the start. It forgets a pool whose disks were out during one start, so `snakeden-pools-missing.service` opens the pools of `machine.toml` that were open on this machine before. Samba, NFS, Docker and Incus start after `snakeden-pools.service`. The VMs start after Samba and NFS and stop before them, because a VM that has a shared folder open waits for the server at shutdown. It makes the folder of a pool that isn't open read-only, so the disk of the system doesn't fill up by mistake.
- `machine/debian-network.sh` hands the network card from Debian's `ifupdown` over to NetworkManager, which the image uses too.
- Older systems need Btrfs. A hook of apt makes a snapshot of the subvolume with the system before dpkg updates a package. The data of apps, Docker, Incus and the home folders are in subvolumes of their own, so they stay when the system goes back. `/boot` is a part of the system, because a kernel and its modules have to match. GRUB lists the snapshots under "Older systems". A snapshot that was started there changes places with the current system during that start, so it also counts for the next one.

A change of SSH, the firewall or the network is on trial (`machine/debian-trial.ts`). Before anything changes, `/etc/snakeden/debian-trial` gets a copy of each file and a shell script that restores them. That is the same disk as the files themselves, and it needs neither the agent nor `/var/lib/snakeden`. A systemd timer runs the script after 5 minutes. The timer has the end as the time since the start of the machine too, because systemd counts a plain duration from zero again whenever it reads its units anew. After a restart, `snakeden-debian-undo-boot.service` runs it before the network and SSH start. The script and `keep` both begin by renaming the file `pending`, and Linux lets only one of them succeed. A script that fails is run again until everything is restored. A second change during a trial restarts the 5 minutes, and still goes back to the state before the first one.

The firewall for Debian (`machine/debian-firewall.ts`) filters at two hooks. Programs of the machine, containers with `network_mode: host` and Docker's own proxy receive visitors at `input`. For other published ports, Docker first replaces the address, and the visitor arrives at `forward`. Both compare the port that the visitor used (`ct original proto-dst`). The rules depend only on `machine.toml`, on the ports where SSH listens, and on Tailscale's port, so the same machine always gets the same text. What apps open is in a second file that the first one includes. When the firewall is removed on trial, that file stays and still follows the apps until somebody keeps the change, because an undo loads both again. The engine tells the firewall the ports of every app at each start of the agent.

These were the other ways, and why they were left out:

- **Packages for Debian.** They would need a repository and a signature of their own, and the agent can already replace itself.
- **The API of TrueNAS** for pools, alerts and VMs. All of that code would be thrown away once a server gets SnakeDen's own system.
- **A variable for Traefik's folder** in the config repo. Every repo would have to change, and the agent knows the right path anyway.
- **The whole firewall of the image.** It closes everything that it doesn't know, which would cut off the programs of the other system.

`src/whole-system.hosts.test.ts` installs the real program with the command of the den on a Debian with systemd and in a container like that of TrueNAS. It then runs an app, updates it, breaks it, restarts the machine, goes back to the first version, and leaves the den.

`src/debian-changes.hosts.test.ts` changes a real Debian in a VM. Its part `undo` locks itself out, kills the agent and cuts the power in the middle. `updates` installs updates and a kernel that doesn't start, and uses the real agent with a den. A container can't show what happens at the start of a machine.

`src/debian-machine.hosts.test.ts` does the same with a whole machine on Btrfs, which the installer of Debian has made (`image/test/debian/install.sh`). It has three parts. `storage` opens pools, takes one away, opens the shares from another computer, changes the network and empties the battery of a UPS. `system` undoes a failed update, recovers a machine that doesn't start from its menu, and installs a kernel for which ZFS can't be built. `vm` starts a VM from a clone of another disk, copies the disk to the other pool and restores it. To run one on a computer with KVM:

```bash
DEBIAN_MACHINE_TEST=storage bun test src/debian-machine.hosts.test.ts
```

### Slow tests in a pull request

The tests that need a disk, Docker or a VM only run in a pull request that changes something they use. `scripts/what-to-test.ts` finds this out from the files that each test names: what it imports, starts or reads, and what those files name in turn. Dependencies, the build and `checks.yml` run everything, and so does a file that the script can't match with any test. A push to `main` always runs everything before it publishes a release.

GitHub shows a job that wasn't needed as skipped. The job "All checks" fails if a job is missing that should have run, so it's the one to look at before a merge.

### The command on a machine

`snakeden` is the same program. `snakeden agent` is what systemd starts. Everything else is for a person with root rights, and [The command line](command-line.md) explains it.

### The config repo of a machine

The machine reads the [config repo](config-repo.md) itself, with a token that can only read. The den sends the address and the token at the start of each connection, and the machine keeps them in files that only root can open: `access.json` and `repo-token` in `/var/lib/snakeden`.

Whoever chooses the repo chooses what runs on the machine as root. So the machine keeps the first address that it hears, and refuses another one from the den. If the repo has moved, change `GITHUB_REPO` and run this on each machine:

```bash
sudo snakeden repo https://github.com/new-owner/config.git
```

### The key for secrets

While it joins, the machine makes a key for [age](https://age-encryption.org) and shows it once, so that you can save it. Its public half goes into `.sops.yaml`. The machine tells it to the den in each report about its apps, and says whether Git names it. If not, the page of the machine offers to save it there. `sudo snakeden key` shows it too. The private half never leaves the machine. [The command line](command-line.md#the-key-for-secrets) explains how to give a machine its old key back.

## The connection

The agent connects to `wss://<den>/agent/connect`. Nothing connects to the machine. Every message is JSON.

| Order | From  | Message   | Content                                                                                     |
| ----- | ----- | --------- | ------------------------------------------------------------------------------------------- |
| 1     | Den   | `hello`   | A random number of the den (32 bytes)                                                       |
| 2     | Agent | `join`    | The one-time key, the public key, a random number of the agent, a signature                 |
| 2     | Agent | `connect` | The id of the machine, a random number of the agent, the number of its process, a signature |
| 3     | Den   | `welcome` | The id of the machine, the den's public key, its address, a signature                       |
| 3     | Den   | `refused` | A sentence that says why. The connection ends.                                              |

The signatures cover a transcript: a fixed label with the version of the protocol, the kind of message, both random numbers, and the public keys of both sides. A signature of one connection is therefore worth nothing in another one, on another den, or as another kind of message.

After that, both sides send sealed messages: `[number, text, signature]`. The signature covers the hash of the transcript, the direction, the number and the text. The number starts at 1 and grows by one. Whoever receives anything else closes the connection.

TLS already protects the way to the den, but it often ends at a reverse proxy, or at a company that offers a tunnel. Because the messages are signed end to end, neither can add an order here. They can still read what passes: the reports, the logs, the token for the config repo, and the value of a secret while you save it. Use only a proxy that you trust like the den itself.

A signature alone doesn't say when a request was sent. So the agent sends something at least every 20 seconds, and each request names the last message that the den had received. The agent refuses a request when it sent the next one more than a minute ago. Nobody can hold a restart back and deliver it at night.

### Two dens

A machine has one main den, the one that it has joined. It can also listen to a [home den](home-den.md). The agent then keeps a line to each, with numbers, signatures and limits of its own.

- **How it learns of it.** After each connection and each change, the main den sends `home-den` with the address and the public key of the home den, or without them when there is none. The agent takes this message from the main den only, so a home den can't bring in another one. The agent proves to both with the same key who it is.
- **Orders.** Requests of both go through the same locks and the same journal. Whoever comes second waits or is refused, as if one den had asked twice.
- **Reports.** Both dens get every report and every step of a change. An answer to a question, such as the list of backups, goes only to the den that asked.
- **History.** The journal of the agent says which den has asked. A den that was away finds the changes there and adds them to its own history, with the words "the home den" or "the main den". It takes at most 40 in an hour from a machine, and only from one that may listen to a home den.
- **A new network.** The settings stay only if the main den answers over them. The home den counts when the main one wasn't there before either, because it can answer although the way out is gone.
- **What only the main den may do.** It alone can ask for `leave` and `update-agent`, and give the access to the config repo.

`sudo snakeden dens` shows on a machine which dens it trusts and whether each is connected.

The home den gets a new version after the main den. So for some minutes a machine speaks with two versions. Both sides name the version of their protocol at the start and use the lower one, down to `oldestProtocol`. Whoever gets a kind of message or job that it doesn't know leaves it out and keeps the connection.

### Requests

The den can ask for exactly these things, and `parseRequest` in `protocol.ts` checks every field:

| Request           | Arguments                                 | What the agent does                                                                               |
| ----------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `report`          | Whether to look for updates               | Reads everything again and reports it                                                             |
| `download-update` | The id of the version that the person saw | Looks for updates again, refuses if the version is another one, and downloads it                  |
| `install-update`  | The same                                  | Gets this version ready for the next start. Unless it's on the disk, the agent downloads it first |
| `restart`         | The boot id that the person saw           | Restarts the machine, unless it has already restarted since then                                  |
| `test-disk`       | The id of a disk, `short` or `long`       | Starts the self-test of a disk that it has reported itself                                        |
| `go-back`         | The id of the version before              | Starts the version before next time, and pauses updates                                           |
| `switch-system`   | The date of a version                     | The same with any version that the registry has, which it downloads                               |
| `resume-updates`  | None                                      | Ends the pause, and gets the newest version ready for the next start                              |
| `show-file`       | The id of a file that it has reported     | Sends how somebody has changed it, unless it could hold a secret                                  |
| `update-agent`    | A signed description of the program       | Replaces itself, see below                                                                        |
| `leave`           | None                                      | Stops the agent, and deletes the keys                                                             |

These are about apps. Each names the app by its folder in the config repo:

| Request        | Arguments                                                                        | What the agent does                                                                                                                                                |
| -------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `check-apps`   | None                                                                             | Asks Git, and reports the apps                                                                                                                                     |
| `deploy`       | A commit, the id of the changes that the person saw, `byItself`                  | Installs the folder of the app at that commit. It refuses a commit that isn't on `main`, other changes, and with `byItself` a version that has failed here before. |
| `app-action`   | `start`, `stop` or `restart`                                                     | Does that                                                                                                                                                          |
| `undo-app`     | The id of an earlier state that it has reported, the version that the person saw | Goes back to it, with the data                                                                                                                                     |
| `remove-app`   | Whether to keep the data, the version that the person saw                        | Takes the app off the machine                                                                                                                                      |
| `run-job`      | The name of an automation                                                        | Runs it, and waits for its end                                                                                                                                     |
| `stop-job`     | The same                                                                         | Ends its run early                                                                                                                                                 |
| `read-job-log` | The same                                                                         | Sends the end of its log, without the values of `secrets.env`                                                                                                      |
| `follow-logs`  | A service, how many lines                                                        | Sends the last lines and then each new one, until the den sends `stop-logs`                                                                                        |
| `seal-secrets` | A commit, names and values                                                       | Encrypts the values into the `secrets.env` of that commit, or into a new one, and sends back the encrypted file                                                    |

These are about the machine itself:

| Request           | Arguments                                       | What the agent does                                                                                                                                           |
| ----------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apply-machine`   | The id of the differences that the person saw   | Compares the machine with its `machine.toml` again, refuses if something else differs, and makes the changes                                                  |
| `keep-machine`    | Nothing                                         | Keeps changes that it would undo otherwise. The den sends this only to a machine that has reported such changes.                                              |
| `control-vm`      | The name of a VM, `start`, `stop` or `restart`  | Does that, for a VM that SnakeDen has made. A VM that doesn't shut down stays as it is.                                                                       |
| `save-vm`         | The name of a VM                                | Saves how its disk is now                                                                                                                                     |
| `undo-vm`         | The name of a VM, one of its snapshots          | Saves how its disk is now, and makes it what it was. The VM is off meanwhile.                                                                                 |
| `delete-vm-state` | The same                                        | Deletes that state                                                                                                                                            |
| `delete-vm`       | The name of a VM, and its disk if that goes too | Deletes a VM that `machine.toml` doesn't have anymore. The disk only goes if it's the last one that this VM had, and no other VM has it.                      |
| `open-console`    | The name of a VM, the size of the window        | Opens its text console. The den gets `console` messages until it sends `close-console`.                                                                       |
| `find-places`     | None                                            | Sends the pools with their free space, and folders and ISO files on them                                                                                      |
| `make-space`      | None                                            | Removes [old snapshots and images](apps.md#when-the-disk-gets-full) if the disk is almost full. The agent does it by itself, and the den only hears about it. |
| `pause-blocking`  | Whether to pause                                | Lets [Pi-hole](services.md#pause-blocking) on this machine answer everything for five minutes, or ends that                                                   |

These are about [backups](backups.md). Each names a target as `machine.toml` does, except the last three:

| Request                 | Arguments                                                                    | What the agent does                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `back-up`               | None                                                                         | Backs up everything that goes there                                                                                                                         |
| `stop-backup`           | None                                                                         | Ends what runs there                                                                                                                                        |
| `check-backups`         | None                                                                         | Reads all data there again                                                                                                                                  |
| `repair-backups`        | None                                                                         | Takes out what is damaged, and backs up again                                                                                                               |
| `test-restore`          | None                                                                         | Restores something, compares it, and throws it away                                                                                                         |
| `remove-future-backups` | The ids of backups                                                           | Deletes them, if they are dated in the future                                                                                                               |
| `browse-backup`         | A backup, a path inside of it                                                | Sends the names in that folder                                                                                                                              |
| `restore-files`         | A backup, a path inside of it                                                | Puts the file or folder next to where it was, under another name                                                                                            |
| `restore-machine`       | None                                                                         | Installs the apps that Git has and that aren't there yet, with their data                                                                                   |
| `restore-app`           | An app, a target, a backup of it, `now` or `then`, what the person agreed to | Gives the app that data. It refuses a backup of another app. If files are missing in it, it says so and changes nothing until somebody agrees to just that. |
| `list-backups`          | An app or a folder                                                           | Asks every target for the backups of it                                                                                                                     |
| `seal-backup`           | A new password, the sign-in of rclone                                        | Encrypts them for `backup.env` and `backup/rclone.conf`, and sends the encrypted files back. It refuses a password if Git has one.                          |

There is no request that carries a command, a script, a path on the machine or an address to download from, and none may be added. The paths above only choose something inside of a backup, and can't lead out of it. Everything that runs comes from the main branch of the config repo. A new one gets its own entry in `Request`, its own check, and its own function in `src/agent/requests.ts`.

A request that takes longer is a job. The agent writes each job to the disk before it starts, runs it in a systemd unit of its own, and tells the den about every step. So an update that restarts the agent, the network or the den goes on, and the den hears the result when the agent is back. The den never sends a request twice.

Changes of apps run in the service itself, because the journal of `src/agent/apps` survives a restart: when the service is back, it finishes the change or takes it back, and reports the real result under the same id. Each app has one change at a time, and four apps can change at once. The rest waits for its turn. A change of the machine itself, such as an update of the system or a restart, is refused while an app changes, and the other way round.

Changes of the machine itself run in the service too, next to those of apps. Only a change of the network stops the apps from changing, because an app that is just being downloaded or tried would fail without a connection, and its new version would count as broken. While the settings of the machine or a VM change, no system update and no restart can begin. A VM has one change at a time.

A backup goes on next to everything else, however long it takes. When the system is updated or restarted, the agent ends it, and it begins again afterwards. While somebody restores files or a whole machine, no update of the system and no restart can begin. The download of an update works like a backup: it goes on next to everything, and ends when the machine is needed.

A value for `seal-secrets` or `seal-backup` is in no job, no log and no message that comes back. The agent gives it to SOPS in a file in memory, because everybody on a machine can read the arguments of a program.

### Reports about apps

The agent sends the state of all apps when something has changed, once a second at most: what runs, what Git has that isn't installed, the earlier states, and the last changes. It asks Git every ten minutes, and when the den wants to know. A long difference between files is left out when the message would be larger than 512 KB.

Logs share the line with everything else. The agent waits when the line is full, and drops the oldest lines when more than 2 MB wait. The reader sees how many are missing.

The agent runs the automations of `app.toml` itself, by the clock of the machine, so they also run while the den is away. One that can't start, because the app or the machine is just being changed, is tried again for an hour. Every 15 minutes, it also asks the repos that automations wait for.

### How busy the machine is

Every ten seconds, the agent sends how many threads of the processor are busy and how much memory is in use, for the machine and for each app and VM that runs. `src/agent/usage.ts` reads all of it from files of Linux and starts no program:

| Part    | Processor                                  | Memory                                                                                                    |
| ------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Machine | `/proc/stat`, without waiting for disks    | `MemTotal` minus `MemAvailable` in `/proc/meminfo`, minus the cache of ZFS above the least that ZFS keeps |
| App     | `cpu.stat` in the cgroup of each container | `memory.current` minus files and lists that Linux can drop at once                                        |
| VM      | `/proc/<pid>/stat` of its process          | The memory of the process, without the files of the program. A VM keeps what it has used once             |

A part of that cache, such as what ZFS knows about files, is in lists of Linux, and `MemAvailable` may count it as free already. Linux doesn't say how much of these lists belongs to ZFS. So the agent takes off only what surely isn't counted yet, and says too much rather than too little. With 400,000 small files on a pool, that was 1 GB of 9 GB, at most as much as Linux says itself.

Docker lists the containers that run each time. For their cgroups, and for the process of each VM, the agent asks Docker and Incus only once, until they start again. Whatever belongs to no app and no VM of the machine is the share of the system, also a container that somebody has started by hand. The parts never add up to more than the machine.

The agent also makes an average of each minute and keeps the last 60 in memory, so that a restart of the den loses none of them. It sends them with each new connection and whenever a minute ends. The den keeps what it has heard, because a restart of the machine loses the past there. A minute that nobody has measured stays a gap. Only after both have restarted at the same time does the hour begin anew, and the page of the machine says how far back it goes. The chart shows the averages. The highest moment of each minute is kept too, so that "Highest" knows a spike of a few seconds.

The den keeps the last values in memory and never in its database. In the live state they are in `loads`, and the last hour is in `pastLoads`, apart from machines and apps. The first numbers of a machine go to the browsers at once. After that, an open browser gets the news of five seconds together, and only the machines that have changed. With five machines that have twelve apps and a VM each, that makes 33 kB a minute, or 4 kB as they go over the line with gzip. An agent from before December 2026 only tells what each app needs. All others say in their report that they tell more (`tellsUsage`), so the interface keeps room for numbers that are on their way.

The agent reads mount paths and file system types from Linux's mount table (`/proc/1/mountinfo`). It matches each device to the physical disks in the current block device tree from `lsblk`. For Btrfs, it also checks the list of member devices under `/sys/fs/btrfs`. The report includes the name of the mounted device and the IDs of the matching disks. If the inventory is unavailable, the den can still show disk health, but it can't establish which disks back a mount.

For ZFS, the agent reports the mount path of the pool's root dataset when mounted. On the system image, `/mnt` links to `/var/mnt`. The agent checks that link before using the shorter path to match shares. The den uses the pool name to match snapshot schedules, even when a pool has a custom mount path.

The ZFS report identifies the space used by apps, VMs, snapshots and the system, along with reserved space. The rest counts as files. The den matches entries to apps, VMs and shares on the same machine so you can open their details.

For the disk of the system, the den adds up the data of the apps, which the agent measures once a day, and the files that are disks of VMs. The rest belongs to the system, also Docker's images and the earlier states of apps. Btrfs could only count those with quotas, which slow it down.

### Reports about the machine itself

One more message says what differs from `machine.toml`, and what the machine does for others: its shares, the snapshots of folders that it keeps, its UPS and its VMs. If Pi-hole runs here, it says whether that answers and which names it lacks. It also has the pools that are missing, and what ZFS and the disks have written to the journal. The agent looks at all of this once a minute and sends it only when something is different. What doesn't fit into a message is cut, and says so.

### Reports about backups

Another message has the state of each target and what is copied where. It also names disks that somebody has plugged in and that nothing uses, so that the app can offer them. The agent sends it when something has changed. It never has the password.

## The settings of a machine

The agent compares the machine with its `machine.toml` each time that it has asked Git. The differences appear under "Config changes" next to those of its apps, and "Apply changes" makes them first, because an app can need a pool. One that fails doesn't keep the others from being made. The page of the machine shows what went wrong until it has worked.

Nothing new from Git happens without a person. What somebody has agreed to once, the agent looks after by itself: every five minutes it puts back what is missing, for example a share after its pool is there again. It also takes the snapshots of folders and starts the check of a pool for damage once a month. It never changes the network by itself.

The file and its secrets come from the copy of the config repo on the machine. So all of this works without the den and without a network.

### Tests of disks

Disks can test themselves, and find sectors that they can't read before you need them. The agent starts a short test of each disk every week and a long one every month. A long one reads the whole disk, and takes the place of a short one. `[disk_tests]` in `machine.toml` changes how often.

The tests begin between midnight and 5:00, on a few disks each night, so that not all of them are busy at once. In a pool, only one disk tests itself at a time. No test begins while the pool is checked or rebuilt, while a backup runs, or on battery. A test that has begun goes on, because the disk itself makes room for everything else. A disk that sleeps wakes up for its test. On a machine that is never on at night, the tests begin by day after a while.

An error that a test finds is an alert, and the disk counts as failing. After an error in a long test, only another long test without one ends that. You can start it on the page of the machine. A disk that doesn't manage a test for two months also gets an alert.

### Changes from the app

Shares and VMs can be added, changed and removed in the app. It changes the same `machine.toml` that you can edit by hand, with one commit. `src/config/edit-toml.ts` changes only the lines that have to change, so comments and the order stay, and it refuses a file that it doesn't understand. The machine then gets exactly this change: if something else waits for it under "Config changes", the app asks you to apply that first. If somebody pushes something at the same moment, nothing is changed. A new share or VM that the machine can't make is taken back in Git. Any other change that fails stays there, and you find it under "Config changes".

A new folder for a share is made when a person has agreed to it, and only while its pool is open. New people get a user on the machine, with a number from 20000 on that owns no files yet, and their password goes encrypted into `secrets.env`.

Each person of a share can change files or only read. Samba looks at that only when somebody opens the share, so the agent closes it for everybody whose rights have changed. Their computer opens it again by itself, but a copy that runs at that moment fails. The others go on without a break.

The rights of the files count too. New files belong to the group of the person who makes them, and that group can change them. Nobody can write into a folder whose group can't, whatever the share says.

Over NFS, a folder is open for addresses and networks, without a password. Whoever has such an address can open it, so name single computers where you can. The firewall lets everything in over Tailscale, so the Tailscale address of a laptop works as a client too. The laptop then uses the Tailscale address of the machine. The list of exports has the address that the machine sees, which isn't the one of the laptop when a subnet router is in between.

Files that come over NFS belong to the user of the export, whoever saves them. A desktop can have another number for its own user. Its file manager then shows another owner, and everything still works, because the machine decides. The page of the share has the commands for Linux, from `src/features/storage/nfs-mount.ts`. On a desktop, programs wait for several minutes when the machine is away and then get an error, and a file that is being saved can be incomplete then. On a server, they wait.

An agent refuses a `machine.toml` that has something newer than it knows. `machineFormat` in `src/config/machine.ts` goes up with each such addition. The den then asks for an update of the agent before it changes anything there.

### New VMs

A new VM gets a new ZFS volume, `<pool>/vms/<name>`. If there is no dataset `<pool>/vms`, the agent makes one that is never mounted, because it would hide the files of a folder with that name. The disk of a VM that was removed can still be there, so the new one then gets another name. Sizes are in GB, as on the label of a disk. ZFS only makes whole blocks, so the volume gets up to 1 MiB more, and never less. A disk that has its size in GiB keeps exactly that, until somebody makes it larger. The volume is called `…-unfinished` until everything is on it, so no VM starts from half of a system.

The systems to choose from are in `src/config/vm-images.ts`. All are the official images for clouds. The agent downloads the newest one together with the list of checksums from the project itself, and keeps it for the next VM. At the first start, [cloud-init](https://cloud-init.io) in the image makes the user with your SSH key and the right to use `sudo`. It reads that from a small second disk, which `src/agent/machine/seed.ts` makes. Nobody can sign in with a password.

### The network of a VM

The page of a VM shows each network card with its addresses, its MAC address and the bridge or network that it's connected to. The bridge of `[network]` leads into the network at home. Any other network is inside of the machine.

With the [Incus agent](https://linuxcontainers.org/incus/docs/main/howto/instances_create/#install-the-incus-agent-into-virtual-machine-instances) in the VM, Incus knows all of its interfaces. `src/agent/machine/vm-network.ts` puts the addresses of the card at home first. A bridge or a VLAN that the VM has made on a card counts to the card. An interface of Tailscale or a VPN comes after the cards, and those between containers in the VM are left out. Without the Incus agent, the machine only knows addresses that it has heard from. The address that a VM had last is kept for as long as its card stays the same, and the page shows it while the VM is off.

What a card receives and sends comes from the counters of Linux for the other end of its cable, together with [how busy the machine is](#how-busy-the-machine-is). They begin at zero when the VM starts.

The console is the text console of the VM. Systems from the list have one. An installer that only shows a picture can't be used in the app, because that needs a viewer for SPICE in the browser, which is a large program of its own. Each VM has one console at a time, and the newest takes the place of the one before. It ends when you log out, when the password changes, or when the passkey that you logged in with is removed.

### Snapshots of a VM

Use a snapshot to return to an earlier state on the same disk. A snapshot made while the VM runs can require file system or database recovery at startup. If the disk fails, its snapshots are lost too.

For a copy on a different pool, [select the VM in Backups](backups.md#choose-folders-and-vms). Use **View disk copies** on the VM to [restore to a separate disk or switch back](backups.md#restore-a-vm-to-a-new-disk).

A VM can have 50, and the one that is saved before going back always has a place. To go back, the agent makes sure that no other VM runs on this disk, shuts the VM down, takes a snapshot of now, and writes the blocks that differ. `zfs rollback` would be faster, but it deletes every newer snapshot. A clone would be another volume, and [the copies on another pool](backups.md#disks-of-vms) couldn't go on. If the power fails in the middle, the VM stays off until you go back again.

### A change of the network

A wrong address would cut the machine off. So the agent tries the new settings for two minutes and asks the den over a new connection. If the den doesn't answer, the old settings come back. NetworkManager also does that by itself after five minutes, in case the agent is gone, and a restart of the machine forgets settings that haven't proven to work.

If the den runs on the same machine, it always answers. The agent then also asks the server of the config repo, which is outside.

### At the start

The service begins with the machine: it takes a change of the network back that was interrupted, unlocks folders and mounts them, and starts the VMs that were waiting for them. Then it finishes the changes of apps that were interrupted, and clears away what an interrupted backup has left. Only after that does it accept new ones.

### After an outage

When a machine starts again after a power cut, or because its UPS had been almost empty, the agent waits until every app and VM that should run does, for ten minutes at most. Then one alert says that everything is back, or names what isn't. Apps that somebody has stopped and VMs without `autostart` don't count. The alert goes away by itself after a day. A restart that somebody has asked for gives none.

The agent writes down when it is told to end. If that is missing at the next start of the machine, the machine went off without shutting down. `src/agent/comeback.ts` does this.

## Alerts compared with TrueNAS

TrueNAS 25.10 has almost 150 kinds of alerts. They are in `src/middlewared/middlewared/alert/source` of its source. This is what becomes of those that matter at home:

| TrueNAS warns about                             | In SnakeDen                                                                                                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A pool that isn't healthy, or almost full       | Yes. Almost full begins at 90 %, and gets urgent at 96 %.                                                                                                                 |
| The disk that the system is on                  | Yes, like every other disk and folder                                                                                                                                     |
| Errors of disks, failed tests, no spare sectors | Yes. SnakeDen also says when a disk doesn't manage its tests.                                                                                                             |
| A disk that is too hot                          | Yes, by the limit that the disk names                                                                                                                                     |
| Snapshots, replications and rsync that fail     | Yes, for snapshots of folders, for backups and for copies of VMs. SnakeDen also says when a backup is late or damaged, or when a test of it fails. A success is no alert. |
| Shares that can't be used, or are locked        | Yes, with the reason                                                                                                                                                      |
| The UPS: on battery, low, silent, worn out      | Yes                                                                                                                                                                       |
| Apps that can't start                           | Yes, also apps that are down, unhealthy or only partly running, and Docker itself                                                                                         |
| Errors that the memory can't correct            | Yes. TrueNAS only does that on its own hardware.                                                                                                                          |
| A clock that is wrong                           | Yes, from five minutes on. On the machine that the den runs on, nobody notices.                                                                                           |
| Updates of the system                           | Only when one has waited for a week, closes a serious hole, was refused or didn't work                                                                                    |
| Updates of apps, new features of a pool         | No alert. "Updates" lists those of apps.                                                                                                                                  |
| Changed files of the system                     | No alert. The page of the machine lists them.                                                                                                                             |
| Certificates that end soon                      | Not yet. Traefik renews them by itself, but nobody is told when that fails.                                                                                               |
| Failed sign-ins over SSH                        | No. SSH only takes keys, never a password, and on a server that the internet reaches, the tries never stop. The den itself slows down whoever guesses its password.       |
| Old SMB protocols and weak passwords for shares | Not needed. Samba refuses them.                                                                                                                                           |
| Too many snapshots, full quotas                 | No. SnakeDen deletes old snapshots itself, and sets no quotas.                                                                                                            |
| The wear of an SSD                              | No. Most SSDs work long after the number that their maker names. The alert comes when the spare memory runs out.                                                          |
| iSCSI, Active Directory, KMIP, FIPS, VMware     | No, because SnakeDen has none of these                                                                                                                                    |
| Two controllers, enclosures, licenses, support  | No. These are about the hardware and the contracts of the company behind TrueNAS.                                                                                         |

SnakeDen also warns about a machine that is offline, a VM that has failed or is gone, a DNS server at home that doesn't answer, and two copies of a machine.

## What an attacker could do

| Attack                                                 | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record a connection and send it again                  | Both random numbers are new in every connection, so no old signature fits. Inside a connection, the number of each message must be the next one.                                                                                                                                                                                                                                                                                                                                                                                          |
| Hold a request back                                    | The agent refuses it after a minute.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Read a pasted command later                            | The key has worked once or its 30 minutes are over.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Use a pasted command first                             | The attacker's own machine joins, and the owner's command fails and says that the key was used. The owner removes the machine that isn't theirs.                                                                                                                                                                                                                                                                                                                                                                                          |
| Guess a one-time key                                   | It has 256 random bits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Steal the den's database                               | It holds public keys and hashes. Neither opens a connection. The den's private key is in a file of its own, `den-key.json`.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Steal the whole data folder                            | The thief can prove to be the den, but every agent connects only to the den's address. If the thief also controls the address or the proxy in front of it, the machines obey the thief. Every machine then has to join again.                                                                                                                                                                                                                                                                                                             |
| Control the reverse proxy, or the tunnel that ends TLS | On this connection, the proxy can read the reports and cut the line, but not give orders. The web app passes through the same proxy, though. It could read the password there and use the den like its owner. While a machine joins, it could also change the script that the command downloads. Use only a proxy that you trust like the den itself.                                                                                                                                                                                     |
| Take over the den                                      | The attacker can send every request from the list, on every machine, and can offer another address. That can stop and remove apps, delete their data on the machine, and go back to older versions. Only what is on the main branch of the config repo can be installed. The den also holds a GitHub token that can write there, though. Protect the branch with a rule if that is too much for you. A new program for the agent needs a signature that the den can't make.                                                               |
| Use the console of a VM                                | The line is only open for a browser with a session, on a page of the den itself: the den compares the address that the browser names. A key for the command line can't open it. Whoever has a session can already change everything on the machine, so the console gives no new right.                                                                                                                                                                                                                                                    |
| Take over the home den                                 | [Security of the home den](home-den.md#security) says what that means and what to do.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Take over one machine                                  | Its agent can only speak for itself: the den takes the id of the machine from its key and never from a report. The den checks the size and shape of every report, removes characters that steer a terminal, and limits how many messages it takes from one machine, also over several connections. What it calls its shares, folders and VMs only ever belongs to the machine itself, whatever the names say. A machine can have 20 alerts at a time and 40 new or worse ones in an hour. After that, one alert says that there are more. |
| Copy a machine with its disk                           | See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Open many connections                                  | An unknown connection has ten seconds for its first message. One address can have four waiting at the same time, and all together 256. A new one takes the place of the oldest.                                                                                                                                                                                                                                                                                                                                                           |
| Restore an old backup of the den                       | Machines that were removed after the backup are back in the list, and their keys work again. So do the old keys of machines that were set up again after it. Remove those machines once more, or set them up again. For a home den, see [its security](home-den.md#security).                                                                                                                                                                                                                                                             |

### A machine that was copied

A copy of a disk or a VM has the same key. Each process of the agent makes a random number when it starts, and names it in every connection. If the den hears from a process, then from another one, and then from the first again, two machines are running. The den then refuses every request that changes something, and reports a problem until only one of them has been heard for ten minutes. On the copy, run the command from "Add machine" with a new name. A new one-time key always makes a new key pair.

A copy that runs only while the original is off can't be told from it.

### A clock that is wrong

The handshake uses random numbers and never the time. Only the den's own clock decides when a one-time key ends. If that clock is set back by more than five minutes, the keys from before don't work anymore. The agent sends its own time with every report, and the den moves all dates in the report by the difference. A certificate can't be checked with a clock that is wrong by months. The command then says that the clock is the cause.

### A den that moves to another address

The agent trusts the den's key and not its address. While the old address still works, the den tells its new one in `welcome`. From then on, the agent tries that one first. It also keeps the address that somebody last gave it on the machine itself, so a wrong one can't cut it off. If the old address is already gone, run this on each machine:

```bash
sudo snakeden address https://new.example.com
```

### A lost key of the den

Include `den-key.json` in the backups. If it's missing or damaged while machines need it, the den still starts, but no machine can connect or join. Copy the file back from a backup, and they connect again without a restart of the den.

If there is no backup, write the word `new` into the file and restart the den:

```bash
echo new > /data/den-key.json
```

The den then makes a new pair and forgets the keys of all machines. They stay in the list, and each has to be set up again on its page. The den never does this by itself, because a file that is only missing for a moment, for example because a folder isn't mounted, would otherwise cost every machine.

## Updating the agent

The image of the den holds the agent for both kinds of processors. A new den can so offer a new agent, but it must not be able to install any program that it likes. So the description of a program (version, processor, SHA-256) is signed with an Ed25519 key that is not in the den. The public half is in `src/agent/release-key.ts` and becomes part of the agent. The agent refuses a description without a valid signature, for another processor, or with a version that isn't newer than its own.

The new program replaces the old one with a rename, and the old one stays next to it. If the new one can't connect to the den within five minutes after its first start, it puts the old one back.

Without a release key, the den offers no update. This command on the machine then replaces the program. It trusts the address of the den, like the command that joined the machine:

```bash
curl -fsSL https://den.example.com/agent/install.sh | sudo sh -s -- https://den.example.com --update
```

[Making the release key](#making-the-release-key) explains how to turn it on.

### Making the release key

1. Run `bun scripts/build-agent.ts new-key`. It prints a private key and writes the public one to `src/agent/release-key.ts`.
2. Put the private key into the GitHub secret `AGENT_RELEASE_KEY`, and into a safe place of your own.
3. Commit `release-key.ts`. Agents that were built before don't know the key, so run the command with `--update` on their machines once.

Only the image build on a push to `main` receives the private signing key. Docker mounts it as a build secret. Pull requests build unsigned agents. Once you commit the public key, a release build fails if the private key is missing or belongs to another key pair.

The program has the number of the GitHub build that made it, as the last part of the version of the den's image. So each new image offers its machines the program in it, also when nothing in it has changed. A program that somebody builds from the sources has the number 1.

## Restarting a machine

The question names the apps that will stop. The den notes them and the boot id, and asks the agent to restart. It then waits for a report with another boot id, and until every one of these apps runs again. If an app doesn't come back within ten minutes, the change fails and names it.

The den can run on the machine that restarts. It finds that out by comparing the boot id with its own, because a container has that of its machine. The den that starts afterward reads the restart record from its database and checks whether the apps came back. You can choose "Go back" while it waits for reports. A second change to the machine still has to wait for the first change to finish.

## Updating the system

The whole system is one image, and `src/agent/bootc.ts` updates it with [bootc](https://bootc.dev). The agent never restarts the machine by itself.

SnakeDen checks for and downloads system updates between 2 and 5 a.m. If the machine was off, it catches up during the day. Downloads need 5 GB of free space and run at low priority.

Choose **Install update and restart** to start the downloaded version. Check the version in the confirmation and review the apps and VMs that will stop. Choose **Restart without updating** to restart on the current version. SnakeDen checks for the update again after the restart and reuses any parts still on disk. When updates are paused or no update has been downloaded, choose **Restart machine**.

The version before stays on the machine too. When a new version doesn't work, [the machine goes back to it by itself](system-image.md#an-update-that-doesnt-work). The agent then leaves that version alone and waits for the next one. It also doesn't offer it as the version to go back to, because nothing watches a machine that goes back. If you chose the version yourself, updates aren't paused anymore, unless they were before.

The agent compares the newest image in the registry with the one that runs. `bootc upgrade --check` can't answer that: it compares with the image that was downloaded last, so it finds nothing after a version was downloaded or didn't work. The agent only uses it because it checks the signature. An image that is older than the one that runs is never installed as an update, and the page says so.

Only an image with SnakeDen's signature can be installed, once the system comes with the key for that.

### Alerts about updates

| Alert                                     | When                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| The update closes a serious security hole | Half a day after the machine first heard of the hole, also while updates are paused             |
| The update has waited for a week          | A week after the first update that nobody has installed                                         |
| There were no updates for two weeks       | The version that runs is older than that, and there is no newer one or the machine can't get it |
| The update isn't signed                   | At once                                                                                         |
| The new version didn't work               | At once                                                                                         |

The label `org.snakeden.security` of the image says when the newest version was built that closed a serious hole. If the version that runs is older, the update is urgent, however many versions the machine has skipped. The build finds this out from the advisories of AlmaLinux. Docker, Tailscale, ZFS and Incus have none, so nobody is told about holes in them this way. Without the label, only the week counts.

### Going back

"Older versions" on the page of a machine, under "System", lists all versions that the registry has, by date. The one from before the last update needs no download. After you have chosen one, it starts with the next restart, and updates are paused until you choose "Resume updates". Until then, the machine only looks what is new.

The agent isn't part of the image, so it stays as it is when the system gets older. Pools can be a problem, because an older ZFS doesn't know what a newer one can write. Before it goes to any other version, the agent compares what the pools use with what the ZFS of that version knows, and refuses if something is missing. That needs the label `org.snakeden.zfs`, which has the version of ZFS.

### What somebody has changed by hand

Everything outside of `/etc` and `/var` is read-only and always as in the image. The image has its own version of `/etc` in `/usr/etc`, so `src/agent/changed-files.ts` can tell what is different. The page of the machine and `snakeden changes` list these files. Three kinds of differences are left out:

- what each machine writes for itself, such as its name, its keys for SSH and its time zone
- what SnakeDen writes. It says so in each of its files.
- users and groups that are in `machine.toml` or belong to a program of the system. For all others, the list says who they are.

The app shows the difference only for a few kinds of files that never need a secret, such as `/etc/hosts` and the settings of the kernel. If a line in one looks like a password anyway, it shows nothing. For every other file, compare the two on the machine:

```bash
diff /usr/etc/samba/smb.conf /etc/samba/smb.conf
```

## Removing a machine

The den refuses to remove a machine while apps run on it. Otherwise it asks the agent to leave, waits until it has confirmed that, and forgets the key. The data of apps stays on the machine. An offline machine can be removed too. Its agent is refused from then on, and `sudo snakeden leave` cleans it up.

A machine in wrong hands could keep an app running or make up a change that never ends, so that it can't be removed this way. `POST /api/machines/expel` therefore checks nothing and waits for nothing: it forgets the key, closes the connection, ends every change on the machine and takes it out of the list, all at once.

A machine whose agent hasn't answered for a while can be set up again. Its old key works until the new command has been used.

## Rejected alternatives

- **SSH from the den.** It needs an open port and a key in the den that can do everything.
- **Client certificates.** The reverse proxy would have to pass them on, and every proxy does that differently.
- **Polling over HTTPS.** Every request would need its own signature against replay, and a restart would wait for the next question.
- **Signing only the handshake.** Whoever ends the TLS connection could then add orders after it.
- **Letting the den vouch for new agents.** A den in wrong hands could then run any program as root on every machine, and the closed list of requests would be worth nothing.
