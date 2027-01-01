# SnakeDen on Debian

SnakeDen can run the apps of a server that has Debian, and look after the rest of the server as far as you want. Adding a machine erases nothing.

SnakeDen installs, updates, undoes and backs up apps, runs automations, and shows logs and how busy the machine is. It also shows which updates of Debian wait, and installs them when you agree. Everything else is up to the [settings](#settings-for-debian) in your config repo: packages, automatic updates, SSH, a firewall, ZFS pools, snapshots, users, shares, a UPS, the network and VMs. SnakeDen changes only what `machine.toml` names, and only after somebody has applied the difference.

## Before you begin

You need:

1. **Debian 13 or later**, with systemd.
2. **Docker** with the plugins for Compose and Buildx. [Install it from Docker's own packages](https://docs.docker.com/engine/install/debian/). Podman doesn't work.
3. **Root rights**, directly or with `sudo`.
4. **[Tailscale](https://tailscale.com/download/linux)**, if this is the first machine and gets the den.

## Add a machine to your den

1. Open SnakeDen, choose "Machines" and then "Add machine", and give the machine a name.
2. Copy the command and run it on the machine. It installs what is missing from Debian's packages (`git`, `nftables`, `rclone` and `restic`, and `smartmontools` on a real computer) and [SOPS](https://github.com/getsops/sops) from its project. It never removes a package and never changes Docker.

   At the end you see a key and this line:

   ```
   Joined. This machine is connected.
   ```

3. Save the line that starts with `AGE-SECRET-KEY-1` in your password manager. It opens the secrets of this machine in the config repo, and isn't shown again.

To use a key that the machine had before, put `--key` at the end of the command.

## Make it the first machine

A den needs a machine, so the first one makes both.

1. Look up the newest version of SnakeDen on [the page of its images](https://github.com/JuanDelPueblo/snakeden/pkgs/container/snakeden). It looks like `0.1.440`.
2. Get everything that is needed. Put the version in the place of `0.1.440`:

   ```bash
   docker run --rm --entrypoint cat ghcr.io/juandelpueblo/snakeden:0.1.440 dist/agent/install.sh | sudo sh -s -- --setup
   ```

   The last line is:

   ```
   Everything is here. Go on with: sudo snakeden setup
   ```

3. Run the setup, and follow [Setting up SnakeDen](setup.md#4-answer-the-questions) from step 4:

   ```bash
   sudo snakeden setup
   ```

Setup needs the ports 80 and 443 for Traefik. If another program uses them, setup names the port and changes nothing.

## Behavior on Debian

| Part                           | On Debian                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine.toml`                 | A setting that isn't in it is up to Debian.                                                                                                                                                                                                                                                                                         |
| Ports of apps                  | A port that Docker publishes and that `ports` in `app.toml` doesn't name stays closed, except over Tailscale. SnakeDen only closes ports of its own apps, and never those of other programs. Apps with `network_mode: host` have all their ports open, unless [`[firewall]`](#the-firewall) closes those that `ports` doesn't name. |
| The way from apps to Tailscale | Open for every app. `tailscale = true` in `app.toml` changes nothing.                                                                                                                                                                                                                                                               |
| Data of an app before a change | Copied file by file, unless `/var/lib/snakeden` is on btrfs. The app is stopped meanwhile, and the copy takes as much space as the data.                                                                                                                                                                                            |
| Updates of the system          | Debian's own. SnakeDen shows [which ones wait](#updates-of-debian), installs them when you press the button, and shows when the machine needs a restart. `[updates]` in `machine.toml` makes Debian install security updates automatically.                                                                                         |
| SnakeDen's program             | The page of the machine shows a command when a newer version is ready. Run it on the machine. With [a release key](machines.md#updating-the-agent), the program updates itself instead.                                                                                                                                             |

## Settings for Debian

Four settings in the `machine.toml` of the machine are only for Debian. All of them are optional. [Pools, shares, network and VMs](#pools-shares-network-and-vms) are described further down.

```toml
packages = ["restic", "htop"]
ports = ["53/udp"]

[updates]
automatic = "security"
snapshots = 5

[ssh]
password_login = false
root_login = false

[firewall]
incoming = "closed"
```

| Setting      | What it means                                                                                                                                                                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages`   | Each package is installed, or another one that provides it. SnakeDen never removes a package, also when you take its name out of the list.                                                                                                           |
| `[updates]`  | With `"security"`, Debian looks for security updates and installs them automatically. With `"off"`, it installs none. Neither restarts the machine. `snapshots` is for a system disk with Btrfs: it's how many [older systems](#older-systems) stay. |
| `[ssh]`      | Whether somebody can sign in with a password, and whether root can sign in. It counts what `sshd -T` says, whichever file has the setting. SnakeDen also reports a `Match` block that allows more than `machine.toml`.                               |
| `[firewall]` | Incoming connections are closed, except for [the ones below](#the-firewall). `ports` has no effect without this setting.                                                                                                                             |

Open "Config changes" to see the differences and apply them. On the machine, `sudo snakeden machine` shows them and `sudo snakeden apply` applies them.

SnakeDen only changes Debian when somebody applies the differences. If you change the machine manually, SnakeDen shows that and doesn't undo it. A setting that `machine.toml` doesn't have is up to Debian, and SnakeDen doesn't report it.

If you remove `[ssh]`, `[updates]` or `[firewall]` from `machine.toml`, SnakeDen's own files for it still count until you apply the change that removes them. After that, the other settings of the machine count again. For SSH, they can allow passwords or root, so check them first. Taking a name out of `packages` changes nothing on the machine.

### Keep a change of SSH, the firewall or the network

A mistake in these settings can lock you out. A change of them takes effect immediately, but SnakeDen undoes it after 5 minutes unless you keep it:

1. Leave your SSH session open.
2. Apply the changes.
3. Sign in over SSH in a new window. After a change of the network, use the new address.
4. Press "Keep changes", or run `sudo snakeden keep` on the machine.

A restart of the machine also undoes a change that nobody has kept. This doesn't need SnakeDen's program to run. `sudo journalctl -u snakeden-debian-undo -u snakeden-debian-undo-boot` shows what was undone.

SnakeDen refuses to turn off sign-in with a password, or as root, when no remaining account has a way to sign in. Keys that only `AuthorizedKeysCommand` or a certificate authority knows don't count for this check.

### The firewall

With `incoming = "closed"`, only these connections reach the machine from outside:

- SSH, on the ports where the SSH server listens
- everything over Tailscale, and Tailscale's own port
- the ports that `ports` in the `app.toml` of an app names
- `ports` in `machine.toml`, for programs of the machine and for containers that SnakeDen hasn't started
- the shares in `machine.toml`: port 445 for the computers in the same network, and port 2049 for the clients of `[[export]]`
- `ping` and the other ICMP messages that a network needs, and answers from DHCP

Ports that Docker publishes for other containers close too, so add the ones that you need to `ports` first. Containers and VMs on the machine still reach it. Bridges of Docker, Incus, LXD, LXC, libvirt and Podman count as inside if they have their usual names. A WireGuard server needs its port in `ports`.

The rules are the nftables table `inet snakeden_host`. SnakeDen never changes the tables of Docker, Tailscale or other programs. If the ports of the SSH server change later, SnakeDen shows a difference. Apply it before you restart the SSH server, or the new port stays closed.

To open the machine again, remove `[firewall]` from `machine.toml` and apply the change "Remove the firewall rules of SnakeDen". You have to [keep this change](#keep-a-change-of-ssh-the-firewall-or-the-network) too, or the machine closes again after 5 minutes.

## Pools, shares, network and VMs

These parts of `machine.toml` work as [the config repo](config-repo.md#machinetoml) describes them. When you name one for the first time, SnakeDen offers to install what it needs from Debian's own packages:

| Setting                                  | What it installs                                                                         |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| `pools`                                  | ZFS 2.3 from the part `contrib` of Debian, with the headers of the kernel                |
| `[[share]]`                              | Samba, with only port 445 open                                                           |
| `[[export]]`                             | The NFS server, only with version 4                                                      |
| `[ups]`                                  | NUT                                                                                      |
| `[network]`                              | NetworkManager, for the one card that leads to the router. Other cards stay as they are. |
| `[[vm]]`                                 | Incus, with the firmware for VMs                                                         |
| `[[group]]`, `[[user]]`, `[[snapshots]]` | Nothing                                                                                  |

Shares need SMB 3.0, which Windows 8 and everything newer has. A machine doesn't show up in Windows Explorer or Finder automatically, so type its address, such as `\\server\media`.

SnakeDen never removes these packages again. If you take a part out of `machine.toml`, it takes away its own settings for it.

The first installation of ZFS takes some minutes, because Debian builds its module on the machine. SnakeDen shows the pools, shares and VMs only after that.

### Pools

SnakeDen never creates or changes a pool. If a pool in `machine.toml` isn't open, it shows the command that opens it:

```bash
sudo zpool import -R /mnt -o cachefile=/etc/zfs/zpool.cache tank
```

After that, the pool opens at every start, with its datasets under `/mnt/tank`. A pool from TrueNAS stays as TrueNAS expects it. Don't run `zpool upgrade` on a pool that TrueNAS has to open again.

To keep it that way, SnakeDen offers to set the property `compatibility` of a pool that doesn't have the newest features in use yet to `openzfs-2.3-linux`. `zpool upgrade` then adds only what that list allows. When you decide to stay on Debian, set the property to `off` and run `zpool upgrade`. There is no way back from that. A pool that `machine.toml` doesn't name keeps its own folders, such as `/tank`.

If a pool isn't there at the start, for example because a cable is loose, its folder in `/mnt` can't be written to. An app that needs it doesn't start, its shares are off, and everything else works. When its disks are back, restart the machine, or open the pool with the command that SnakeDen shows.

To open an encrypted dataset at each start, put its key into `/var/lib/snakeden/machine/keys/tank/private.key` for `tank/private`, readable only for root. SnakeDen unlocks it before Docker starts. Without a key, nothing can be written into the folder of the dataset.

TrueNAS keeps the keys of encrypted datasets in its own settings, so export them there before you replace it.

ZFS may use a quarter of the memory as its cache. Another number of MiB goes into `/etc/snakeden/zfs-memory`, and counts after a restart.

### Permissions of TrueNAS shares

Folders that TrueNAS shares with Windows or uses for apps have NFSv4 access lists. TrueNAS obeys them. OpenZFS on Linux doesn't: it uses only the plain owner, group and mode. The lists stay on the disk, but no program can see them. A user whom a list denied can read a file when its mode allows it, and `chmod` on such files fails with "Operation not permitted".

Before a pool moves, look for shares whose access lists deny somebody something. After the move, make a snapshot, remove the lists and give each share plain owners and permissions:

```bash
zfs snapshot -r tank/media@before-permissions
zfs set acltype=posix aclmode=discard aclinherit=discard tank/media
chown -R 1000:1000 /mnt/tank/media
find /mnt/tank/media -type d -exec chmod 750 {} +
find /mnt/tank/media -type f -exec chmod 640 {} +
```

Only the snapshot has the lists after that. To get them back, run `zfs rollback tank/media@before-permissions`, which also undoes every change to the files since then.

### Replace a dead disk of a mirror

The pool stays open with the disks that are left, and SnakeDen says which pool misses one. `zpool status tank` shows the missing disk as a long number with the word `UNAVAIL`.

1. Shut the machine down, put in a new disk of at least the same size, and start again.
2. Look up the name of the new disk with `ls -l /dev/disk/by-id`.
3. Run `sudo zpool replace tank NUMBER /dev/disk/by-id/NEW-DISK`.
4. Check the progress with `zpool status tank`.

Everything on the new disk is lost. The pool copies its data to it, which can take a day. Apps and shares work in the meantime, but nothing may happen to the other disk. TrueNAS 25.10 can still open the pool afterward.

### ZFS and new kernels

Each new kernel needs a ZFS module of its own, which Debian builds during the update. If that fails, or if a new kernel is incomplete for another reason, the machine continues to start the last one that works. The page of the machine then says so, for example "ZFS couldn't be built for the new kernel 6.12.90". SnakeDen also doesn't ask for a restart while the machine would start the same kernel again. To try once more, run `sudo dkms autoinstall -k` with the version of the kernel after it, and then `sudo update-grub`.

ZFS can't load while Secure Boot is on, so turn off Secure Boot in the firmware of a machine with pools.

SnakeDen takes ZFS only from the version of Debian that is installed, never from `backports`. A newer ZFS could write pools that an older one can't read.

### The network

Without `[network]`, SnakeDen never touches the network. With it, NetworkManager takes over the card that leads to the router, whether it belonged to the settings of Debian's installer (`/etc/network/interfaces`) or to systemd-networkd. The lines for the card in `/etc/network/interfaces` stay there as comments.

The machine gets its new address immediately. SnakeDen goes back to the old settings if the den or the router can't be reached, and also after 5 minutes if [nobody keeps the change](#keep-a-change-of-ssh-the-firewall-or-the-network).

If `/etc/network/interfaces` already has a bridge or a bond with the card, SnakeDen shows that and changes nothing. Give the address to the card itself first.

VMs need `bridge`, for example `bridge = "br0"`, to be in the same network as the machine.

## Btrfs for the system disk

With Btrfs on its system disk, a machine can go back to the system from before an update. Backups of apps before a change take no space and no time either. With ext4, everything else works the same, and the data of apps is copied file by file.

### Install Debian on Btrfs

[A USB stick from SnakeDen](unattended-install.md) installs Debian on Btrfs without questions, and adds Docker, Tailscale and SnakeDen.

To answer the questions yourself, use the installer of Debian 13 (the small "netinst" image for `amd64`), and start it in UEFI mode. These answers matter. The other ones are up to you.

| Question                       | Answer                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Root password                  | Leave it empty twice. Your own account may then use `sudo`.                                                                               |
| Username                       | The one that owns your files, if you have a pool with files. The first account gets the number 1000.                                      |
| Partitioning method            | "Guided - use entire disk", then the disk for the system. Compare its size and model, because it loses its content.                       |
| Partitioning scheme            | "All files in one partition"                                                                                                              |
| The overview of the partitions | Choose the partition with `ext4` and `/`, then "Use as" and "btrfs journaling file system". Go back with "Done setting up the partition". |
| Software selection             | Only "SSH server" and "standard system utilities"                                                                                         |

Then [install Docker](#before-you-begin) and add the machine to your den. The command that adds it puts the data of apps, Docker, VMs and your home folders apart from the system. Docker and Tailscale stop for that for a moment. Sign in again afterward, because your home folder has moved.

The first account is in a group with its own name. If `machine.toml` puts it in another main group, SnakeDen shows the command that changes the group, for example `sudo usermod --gid users sam`. The command also gives the files in the home folder to the new group.

### Install Debian anew on a machine

A machine that is in SnakeDen keeps its name, its permissions and its key for secrets when you copy two files to the new system. You also don't need a new command from "Add machine". This works when the machine ran TrueNAS before, too.

1. Before you erase the old system, copy `state.json` and `age.key` to a safe place. On Debian, they're in `/var/lib/snakeden`. On TrueNAS, they're in the folder that the custom app uses. Both are secret.
2. [Back up your apps](backups.md), because their data is on the old system too.
3. Turn the old system off, or stop SnakeDen on it. The den accepts only one machine with these keys.
4. Install Debian, for example with [a USB stick from SnakeDen](unattended-install.md). If you didn't use the stick, install Docker and run the command with `--setup` from [Make it the first machine](#make-it-the-first-machine).
5. Put both files into `/var/lib/snakeden` on the new system, and connect:

   ```bash
   sudo install -m 600 state.json age.key /var/lib/snakeden/
   sudo snakeden join --again
   ```

   The last line is:

   ```
   This machine is connected again.
   ```

6. Delete the copies, then apply the settings of the machine and restore your apps.

### Older systems

`snapshots` in `[updates]` turns this on. Before each update of a package, whoever starts it, the machine keeps its system as it is at that moment. The newest ones stay, as many as `snapshots` says.

On a machine that was already in SnakeDen before you turn this on, applying `snapshots` first moves the folders with data, which are listed below, apart from the system. Docker, Tailscale and all apps stop until everything is copied. SnakeDen changes nothing and says why if:

- another disk is mounted in one of these folders
- one of these folders has a Btrfs subvolume in it. SnakeDen makes one for each app on Btrfs, so this is also the case when apps were installed before their data was separated
- containers go on without Docker (`live-restore`), or a program still writes into one of these folders

If the system can't be kept before an update, the update goes on, and the page of the machine says so.

Going back changes programs and the settings in `/etc`. These folders stay as they are now, with everything that was written since: `/home`, `/root`, `/srv`, `/var/log`, `/var/lib/snakeden`, `/var/lib/docker`, `/var/lib/containerd`, `/var/lib/incus` and `/var/lib/tailscale`. Pools and your own Btrfs subvolumes aren't touched either.

To go back while the machine still runs:

```bash
sudo snakeden systems
sudo snakeden systems 20260301t120000
sudo systemctl reboot
```

The first command lists the older systems. Put the ID of one into the second command. The system that ran until then stays in the list, so you can return to it.

If the machine doesn't start any more, use its screen and keyboard:

1. Restart the machine. A menu appears for a few seconds.
2. Choose "Older systems" at the end of the menu, and there the newest one from before the update.

The machine then uses this system from now on, also after the next restart.

After going back, automatic updates are off, because Debian would install the same update again. SnakeDen shows this as a difference. Apply it when the update is fixed.

## Updates of Debian

The page of the machine lists the updates under "System": the package, the installed version, the new version, and whether it's a security update. The list comes from the package list that Debian has fetched last, and the page shows how old that is. SnakeDen doesn't fetch a new one, so run `sudo apt update` when the list is too old. With `[updates]` set to `"security"`, Debian fetches it every day.

You can install the updates on the same page. SnakeDen keeps the settings files that you have changed, never removes a package, and leaves the kernels from before on the disk. It doesn't restart the machine, but an update of Docker restarts the containers. An installation goes on when SnakeDen's program restarts in the middle. If the machine loses power, the next installation finishes it first.

**Activity** lists each update of Debian under **Changes**, with the versions of its packages before and after. That includes the automatic ones and those that somebody installs with `apt` on the machine. SnakeDen reads them from `/var/log/apt/history.log`. An update appears a few minutes after it ends, or within about a minute if you started it in SnakeDen. An installation that updates nothing, such as `apt install htop`, isn't listed.

With [Btrfs and `snapshots`](#older-systems), the machine keeps the system from before each update.

Old kernels stay until you remove them with `sudo apt autoremove`. They need space in `/boot`.

Packages that apt holds back are named too. "Restart needed" appears after an update that Debian marks this way, and after the installation of a newer kernel.

### Start an older kernel

If the machine doesn't come up after an update of the kernel, start the one from before. You need its screen and keyboard, or the console on the website of your hosting provider.

1. Restart the machine. A menu appears for a few seconds.
2. Choose "Advanced options for Debian GNU/Linux" with the arrow keys and Enter.
3. Choose the second newest version, without "recovery mode".
4. Sign in, and check which kernel runs:

   ```bash
   uname -r
   ```

5. Remove the kernel that doesn't start, or the next restart uses it again. Put its version in the place of `6.12.74`:

   ```bash
   sudo apt remove linux-image-6.12.74+deb13-amd64
   ```

   This also removes `linux-image-amd64`, the package that brings new kernels.

6. When Debian has a newer kernel, get updates of the kernel again:

   ```bash
   sudo apt install linux-image-amd64
   ```

## Next to other containers

SnakeDen leaves containers alone that it hasn't started. Two things can be in the way:

- **An app with the same name.** SnakeDen refuses to install an app while a Compose project with its name runs, and says so. Stop and remove that project first. Copy its data to `/var/lib/snakeden/apps/<app>` before the first install, with the same owners.
- **The network `proxy`.** All apps with an address share it, and it needs the addresses `172.30.255.0/24`. If other containers use a network with this name and other addresses, setup names them.

## Where everything is

| Place                                     | What it is                                                                                                                                    |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `/var/lib/snakeden`                       | Everything that SnakeDen keeps, with the data of all apps                                                                                     |
| `/var/lib/snakeden/firewall.nft`          | The ports that it keeps closed, as the nftables table `snakeden_apps`                                                                         |
| `/etc/nftables.d/snakeden-host.nft`       | [The firewall](#the-firewall) of the machine. `snakeden-host-firewall.service` loads it at the start.                                         |
| `/etc/ssh/sshd_config.d/00-snakeden.conf` | `[ssh]` from `machine.toml`                                                                                                                   |
| `/etc/apt/apt.conf.d/zz-snakeden`         | `[updates]` from `machine.toml`                                                                                                               |
| `/var/lib/snakeden/machine/apt.log`       | What apt said the last time that SnakeDen used it                                                                                             |
| `/etc/snakeden/system`                    | `snapshots` from `machine.toml`. `/usr/local/lib/snakeden/system` keeps [the older systems](#older-systems) and looks after the menu of GRUB. |
| `/usr/local/lib/snakeden/pools`           | Opens [the pools](#pools) at the start, and protects the folder of a pool that isn't there                                                    |
| `/usr/local/lib/snakeden/network`         | Loads [the network](#the-network), and loads the old one when nobody keeps the change                                                         |
| `/etc/apt/preferences.d/snakeden-zfs`     | Keeps newer versions of ZFS out                                                                                                               |
| `/etc/samba/smb.conf`                     | SnakeDen's settings for Samba, unless you have changed the file. The shares are in `shares.conf` next to it.                                  |
| `snakeden-agent.service`                  | SnakeDen's program                                                                                                                            |
| `snakeden-ports.service`                  | Closes the ports before Docker starts the apps                                                                                                |
| `/usr/local/bin/snakeden`                 | [The command line](command-line.md)                                                                                                           |

## Take SnakeDen off the machine

```bash
sudo snakeden leave
```

The apps go on as ordinary containers, and their data stays. The closed ports stay closed. To open them, run `sudo systemctl disable snakeden-ports.service` and `sudo nft delete table inet snakeden_apps`.

The settings of Debian, pools, shares, the network and VMs stay as well. If the machine has [SnakeDen's firewall](#the-firewall), remove it before you leave, or run `sudo systemctl disable snakeden-host-firewall.service` and `sudo nft delete table inet snakeden_host` afterward.

## Troubleshooting

| What you see                                                 | What to do                                                                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Docker isn't here or doesn't run                             | Start it with `sudo systemctl start docker`, or install it.                                                        |
| Docker has no buildx                                         | Run `sudo apt install docker-buildx-plugin`.                                                                       |
| Another program uses port 443                                | Find it with `sudo ss -ltnp`, and stop it. Often it's another Traefik.                                             |
| This machine already runs containers of a project called …   | Remove that project where it came from, and install the app again.                                                 |
| The machine stays offline                                    | Look at `sudo journalctl -u snakeden-agent`. `sudo snakeden status` shows the address that it connects to.         |
| Another program is installing packages now                   | Wait until apt is done. The page shows the updates again within a minute.                                          |
| An installation of packages was interrupted                  | Run `sudo dpkg --configure -a`.                                                                                    |
| Another program is still installing packages on this machine | Wait until apt is done, and try again.                                                                             |
| The machine doesn't start after an update                    | [Choose an older system](#older-systems), or [start an older kernel](#start-an-older-kernel).                      |
| Another file of SSH or apt counts more                       | Remove the setting from the file that the message names.                                                           |
| A pool isn't open                                            | Check its disks and cables. Then run the command that SnakeDen shows for it.                                       |
| ZFS couldn't be built for a new kernel                       | Nothing right away: the machine starts the kernel from before. [Try once more](#zfs-and-new-kernels) later.        |
| ZFS can't load while Secure Boot is on                       | Turn off Secure Boot in the firmware, and apply again.                                                             |
| A change of SSH, the firewall or the network was undone      | Nobody kept it within 5 minutes. Apply it again, and [keep it](#keep-a-change-of-ssh-the-firewall-or-the-network). |
| The SSH server is off, so its settings can't be compared     | Start it with `sudo systemctl start ssh`, or remove `[ssh]` from `machine.toml`.                                   |

## Next steps

- [Install an app](installing.md)
- [Set up backups](backups.md)
- [Add a server with TrueNAS](truenas.md)
