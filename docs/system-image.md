# SnakeDen's system

Every machine that SnakeDen looks after as a whole runs the same system. It is an image made with [bootc](https://bootc.dev/): a whole Linux that is built, tested and downloaded like a container image. A machine downloads the next version while it runs, restarts into it, and keeps the version before. Nobody installs packages on a machine.

A server can also have [Debian](debian.md), where SnakeDen looks after the parts that `machine.toml` has, or [TrueNAS](truenas.md), where it only runs the apps.

This page explains what is in the system, how to install and update it, how it is built, and what was tested. The files are in `image/`, and `.github/workflows/image.yml` builds and tests them.

## What is in it

| Part                 | Choice                                                                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Base                 | AlmaLinux 10.3 (`almalinux-bootc`), pinned by digest, in the variant for x86-64-v2                                                      |
| ZFS                  | OpenZFS 2.4.5, built from the released source for the kernel of the base                                                                |
| Apps                 | Docker 29 with Compose and Buildx                                                                                                       |
| Virtual machines     | Incus 7.0.2 (long-term support), built from the released source, with QEMU 10.1 and UEFI from AlmaLinux                                 |
| Shares               | Samba 4.24 and the NFS server of the kernel. Both are off until a machine has shares.                                                   |
| Network              | Tailscale, and a firewall with one table of nftables rules                                                                              |
| Secrets and backups  | git, sops, age, restic and rclone                                                                                                       |
| Hardware             | smartmontools, exfatprogs for disks on USB, NUT for a UPS on USB, and the QEMU guest agent for when the machine itself is a virtual one |
| Going back by itself | greenboot, with a check of ZFS, the pools, SSH, the firewall and Docker                                                                 |
| SnakeDen             | The program `snakeden`, and `snakeden-agent.service`, which starts `snakeden agent` once the machine has joined a den                   |

The program can update itself without a restart of the machine. So the image brings it as `/usr/lib/snakeden/snakeden`, and the first start copies it to `/var/lib/snakeden/bin/snakeden`, where it runs from. A newer image leaves that copy alone. `/usr/bin/snakeden` links to it. `/usr/share/snakeden/release` has the name and version of the system, and `/etc/os-release` says the same. `ID_LIKE` there names AlmaLinux and what it comes from.

The image holds no names, keys or passwords.

### What can change on a machine

| Folder                                | On a running machine | After an update          | After going back            | After installing again |
| ------------------------------------- | -------------------- | ------------------------ | --------------------------- | ---------------------- |
| `/usr`, and everything else in `/`    | Read-only            | As in the new image      | As in the old image         | As in the new image    |
| `/etc`                                | Can be changed       | Changes are carried over | As it was before the update | New, see below         |
| `/var`, with `/home`, `/root`, `/mnt` | Can be changed       | Stays                    | Stays                       | New                    |
| `/var/lib/snakeden`                   | Can be changed       | Stays                    | Stays                       | Stays                  |

A change in `/etc` that was made after an update is missing after going back. What must not be lost belongs in `/var/lib/snakeden`.

### SELinux

SELinux is on. It stops systemd from starting programs in most of `/var`, so the image gives `/var/lib/snakeden/bin` the type of `/usr/bin`. A program that is written into that folder gets the right type. One that is moved there from another folder keeps its old type, and needs `restorecon`.

Containers aren't confined by SELinux, because Docker's option for that is off. So don't add `:z` or `:Z` to the volumes of an app. Those options change the labels of all files in a folder, and a folder that is shared has to work for Samba and NFS too. Samba may use every folder that its configuration names. What Samba keeps, passwords included, is in `/var/lib/snakeden/samba`.

### The disk of the system

| Partition | File system | Size         | What it is for                                                                                                       |
| --------- | ----------- | ------------ | -------------------------------------------------------------------------------------------------------------------- |
| 1         | None        | 1 MB         | The bootloader for BIOS                                                                                              |
| 2         | FAT         | 512 MB       | The bootloader for UEFI                                                                                              |
| 3         | ext4        | 2 GB         | `/boot`. The bootloader counts failed starts in a file here. GRUB can't write to btrfs, so this can't be part of it. |
| 4         | btrfs       | All the rest | The subvolume `system` with the system and `/var`, and the subvolume `snakeden` as `/var/lib/snakeden`               |

An app keeps its data in a subvolume of its own in `/var/lib/snakeden/apps`, so that it can have snapshots of its own. The files of Docker's images are on the same btrfs, but Docker uses overlayfs for them and not its driver for btrfs. They belong to `system`: after installing again, Docker downloads them again.

AlmaLinux builds the module for btrfs into its kernel package. Red Hat doesn't.

If this disk's data can't be mounted, the machine still starts and answers over SSH, without Docker.

### Memory

Without a limit, the cache of ZFS takes nearly all memory and gives it back too slowly when an app or a virtual machine wants it. It may use a quarter: 1 GB of 4 GB, 16 GB of 64 GB. To change that on one machine, write a number of MiB into a file:

```bash
echo 24576 > /etc/snakeden/zfs-memory
systemctl reload snakeden-zfs-memory
```

There is no swap on a disk. Instead, up to half of the memory, 4 GB at most, can hold compressed memory (zram).

### The firewall

From other networks, only SSH and Tailscale's own port are open. Everything is open over Tailscale. Ports that containers publish and the ports of shares are closed too. The agent opens the ones that `app.toml` and `machine.toml` ask for. By hand, put a rule on the machine:

```bash
echo 'add rule inet snakeden allowed udp dport 53 accept' > /etc/snakeden/firewall.d/dns.nft
systemctl reload snakeden-firewall
```

That is for a program of the machine. For shares, open 445 for Samba and 2049 for NFS, both TCP. For a container, name the port that visitors use, which is the first one in `"8053:53"`:

```
add rule inet snakeden published meta l4proto udp ct original proto-dst 8053 accept
```

Docker replaces the port before the firewall sees it, and many containers listen on the same one. So a rule with `dport` would open all of them, and rules in `allowed` don't count for containers.

Containers can't reach other devices in Tailscale. [`tailscale = true`](config-repo.md#the-way-to-tailscale) in `app.toml` lets one app out.

### Starting and stopping

Pools come first at the start, and last at the end:

1. ZFS opens the pools and mounts them.
2. Docker, Incus, Samba and NFS start. Virtual machines with `boot.autostart` start.
3. At a shutdown, Incus asks each virtual machine to shut down, and waits as long as its `boot.host_shutdown_timeout` says. Docker stops each app and waits as long as its `stop_grace_period` says. Together, Docker gets up to 5 minutes and Incus up to 10.
4. The pools are closed.

Docker's option `live-restore` is off on purpose. With it, Docker leaves the containers running when it stops, and at a shutdown they would lose their pools before they have stopped.

If a pool is missing, a unit makes the folder where it belongs immutable. An app that has its data there then fails to start, instead of making an empty folder and beginning anew. The other apps start. When the pool is back, start the app again, because Docker doesn't try again by itself. If another pool was open in the meantime, ZFS has forgotten the missing one, and it has to be imported again by name.

The list of pools that ZFS keeps is in `/etc`, which goes back together with the system. The image therefore saves a copy in `/var/lib/snakeden` at each shutdown, and uses it when it's newer. It also notes the names of the pools there. After an update, the new version must open all of them. A pool that was imported without `-o cachefile=/etc/zfs/zpool.cache` is open only until the next restart, and isn't missed then.

SSH waits until the pools are open. A pool that takes minutes to open keeps the machine away for that long.

The image itself doesn't start a scrub, which finds silent damage on the disks. The agent does, once a month for each pool in `machine.toml`. It also reads what smartd and the event daemon of ZFS write to the journal, and tells the den about it. What they said in the last 24 hours stays known when the agent restarts.

### The console at startup

During startup, `snakeden-boot-brand.service` prints the SnakeDen logo and the version in `/usr/share/snakeden/release`. A local screen shows the logo in green. A serial console shows an ASCII version. Startup messages, including failures, continue on the same screen. The service stops writing to an unresponsive console after three seconds.

If you change the app icon in `src/web/icons/mark.svg`, run `bun scripts/make-boot-logo.ts` from the project root with Playwright's Chromium installed. Commit both generated text files in `image/root/usr/share/snakeden`.

## Installing

What belongs to one machine arrives with the installation: who may log in, the name, and the address that updates come from. One program does the work in all cases, `/usr/libexec/snakeden/install` in the image. It touches only the disk that you name.

There is no password. You log in as `root` with an SSH key.

Name the disk as `/dev/disk/by-id` has it. A name such as `/dev/sda` can mean another disk after the next start. This lists the disks with their serial numbers, and then the names, which contain these numbers:

```bash
lsblk --nodeps -o NAME,SIZE,MODEL,SERIAL
ls -l /dev/disk/by-id
```

If the machine has a system that works now, such as TrueNAS, and room for one more disk, install on another disk and unplug the old one. It's the best way back: plug it in again, and everything is as before.

After the installation, the old system can still start instead, because the mainboard remembers it as the first choice (UEFI). Choose the disk with SnakeDen in the boot menu of the mainboard, and put it first in the settings.

These commands need a published image. There is none yet, see [Keys](#keys). To try the system before that, [build it](#how-it-is-built) and use the name of your own image.

### From a USB stick

Build the ISO as root on a computer with podman. It holds the whole system, so the installation needs the network only to fetch your public keys.

```bash
sudo podman pull ghcr.io/juandelpueblo/snakeden-os:stable
sudo image/install/build-iso.sh ghcr.io/juandelpueblo/snakeden-os:stable ghcr.io/juandelpueblo/snakeden-os:stable .
```

Start the machine from the stick. It lists the disks and what is on them, and asks for the disk, the name of the machine, and your name on GitHub or a web address with your public keys. Whoever has one of these keys may then log in. If there is something on the disk, it asks you to confirm.

To install without a screen, copy `image/install/answers.txt` to a second stick whose file system has the label `ANSWERS`, and fill in the disk, the name and the key first. The machine installs itself and switches itself off. Then take both sticks out. If they stay in, the machine starts from them again. It then says that SnakeDen is on the disk already and changes nothing, unless the file says `data=keep`.

### On a disk, from another Linux

This also works from the rescue system that many providers have, when it has enough memory for the image. For one with less, see [In place of a running Linux](#in-place-of-a-running-linux).

```bash
sudo podman run --rm --privileged --pid=host --security-opt label=type:unconfined_t \
  --volume /dev:/dev --volume /var/lib/containers:/var/lib/containers --volume "$PWD/key.pub:/key.pub:ro" \
  ghcr.io/juandelpueblo/snakeden-os:stable \
  /usr/libexec/snakeden/install --disk /dev/disk/by-id/DISK --key /key.pub --name server
```

It refuses a disk that isn't empty. Add `--erase` to lose what is on it. It always refuses a disk that is in use, and one that belongs to a RAID, to LVM or to an encrypted disk that is open, because other disks may depend on that. `--pid=host` lets it see what the machine has mounted.

### In place of a running Linux

This is for a rented machine without a screen or a stick. It replaces the system that runs, and everything on its disk is lost. It was tested on Debian 13 only. It needs systemd 254 or newer, 1.4 GB of free memory, and a key that may log in as `root`. At many providers, only a user such as `debian` may log in. Then add your public key to `/root/.ssh/authorized_keys` first, on a line of its own. Lines there that begin with a command (`command="..."`) aren't taken over.

```bash
apt install podman
podman run --rm --privileged --pid=host --network=host \
  ghcr.io/juandelpueblo/snakeden-os:stable \
  /usr/libexec/snakeden/replace-linux --disk /dev/disk/by-id/DISK --name server
```

A system can't erase the disk that it runs from. So this makes a small system in memory out of the image, and the machine goes on in it without a restart. That small system downloads the image, installs it and restarts. The keys that may log in as `root` stay the same. An address that doesn't come from DHCP is taken over, IPv4 only.

In a rescue system, add `--rescue`. Without it, the program refuses a disk that the running system isn't on.

A rescue system keeps everything in memory, and the image takes more than 4 GB there. Let podman use the disk that gets erased anyway. This deletes everything on `/dev/vda`:

```bash
lsblk # nothing of the disk may be mounted
wipefs --all /dev/vda
mkfs.ext4 -F /dev/vda
mkdir -p /var/lib/containers && mount /dev/vda /var/lib/containers
podman run --rm --privileged --pid=host --network=host \
  ghcr.io/juandelpueblo/snakeden-os:stable \
  /usr/libexec/snakeden/replace-linux --disk /dev/vda --name server --rescue
```

There is no old system then that could come back. Tell the provider's panel to start from the disk again before the machine restarts.

Before anything changes, it checks the key, the name, the disk, the network card and whether the image can be fetched. It doesn't work with a RAID, LVM, an encrypted disk, or a network over a bond, a bridge or a VLAN. If the small system can't fetch the image, it restarts, and the old system is back.

If the installation itself fails, the small system still answers over SSH. `journalctl -u snakeden-replace` has the reason. After a restart in that state, the machine may not start any more, so make sure first that the provider has a rescue system.

### Installing again

To repair a system or to start over without losing apps, install again on the same disk with `--keep`, or answer "yes" when the stick asks whether to keep the data:

```bash
/usr/libexec/snakeden/install --disk /dev/disk/by-id/DISK --keep
```

It replaces the system and leaves `/var/lib/snakeden` as it is, with the data of the apps and their snapshots. It also takes over what makes the machine itself: its name, its keys for SSH and Tailscale, who may log in, its network settings, `/etc/snakeden` and the list of its pools. If the machine has gone back to an older version, the settings are those of that version. A key that you name is added to the keys from before. Pools open by themselves at the next start.

Everything else on the system disk is gone, such as Docker's images and containers, the definitions of virtual machines and users for shares. The agent makes them again from the config repo.

### A new system disk

Pools aren't opened by themselves on a new system disk, because the machine doesn't know them. `zpool import` lists them. `-f` is needed when the old system didn't close the pool:

```bash
zpool import -f -R /mnt -o cachefile=/etc/zfs/zpool.cache tank
```

After that, they open at each start. What was only on the old system disk has to come from a backup.

## Updating and going back

SnakeDen decides when a machine updates. The timer of bootc that updates and restarts by itself is off.

| Command                         | What it does                                                                                                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bootc upgrade --check`         | Asks the registry. `bootc status --json` then has the update in `status.booted.cachedUpdate`.                                                                                                                            |
| `bootc upgrade`                 | Downloads the update, which runs after the next restart, whatever the reason for that restart is                                                                                                                         |
| `bootc upgrade --download-only` | Downloads it, but a restart doesn't start it until `bootc upgrade --from-downloaded` has run. A restart for another reason loses it. Run it again then: the files are still there, so there is nothing left to download. |
| `bootc rollback`                | Makes the version before run after the next restart                                                                                                                                                                      |
| `bootc status --json`           | Shows what runs, what waits and what was before                                                                                                                                                                          |

`image/fixtures/` has real answers for all of these states. `bootc upgrade --check` doesn't tell with its exit code whether there is an update. After going back, `cachedUpdate` still names the version that the machine just left, so the agent must remember which one that was.

To go to a certain version, run `bootc switch ghcr.io/juandelpueblo/snakeden-os@sha256:...` with its digest. The machine stays on it until `bootc switch ghcr.io/juandelpueblo/snakeden-os:stable`.

### An update that doesn't work

greenboot checks the first start of a new version: ZFS loads, SSH, the firewall and Docker each run, and every pool that was there before is there again. A pool whose first dataset isn't mounted by choice (`canmount=off` or another `mountpoint`) only has to be open. If that fails three times, or if the version can't start at all, the machine goes back to the version before by itself. `status.rollback` then names the broken version, and nothing is staged. The journal has the reason, unless the version couldn't start.

A version that hangs before the check is restarted after 20 minutes, which counts as a failed start.

The check judges only a version that has never been healthy on the machine. Otherwise a broken data disk would make a good system restart again and again.

As AlmaLinux ships greenboot 0.16.6, it never goes back. Its bootloader part is written at the installation, so greenboot can't be added by an update later. Two additions in the image make it work:

- greenboot notes at a shutdown that an update comes next, but nothing made it do so. Version 0.16.7 corrects this.
- greenboot counts failed starts only after its check has failed once. A version with a kernel that can't start never gets that far, so the machine would try it forever. The image sets the counter before the first start.

`/etc` goes back too, to how it was before the update. `/var` and the pools stay as they are. An app that changed its database after the update still has the changed one.

## Virtual machines

Incus runs virtual machines only. Containers of Incus aren't set up. Incus starts when something talks to it or when a virtual machine has to start with the machine. SELinux lets it run without additions, because AlmaLinux's rules for containers know Incus. A virtual machine runs as the user `incus`, not as `root`. Incus also has an option that gives each virtual machine its own label of SELinux (`INCUS_SECURITY_SELINUX`). AlmaLinux's rules don't fit it: with the option on, no virtual machine starts. So it is off.

Three things are left out: the program that lets Incus run commands inside a virtual machine, folders of the machine inside a virtual machine, and a network of Incus's own with DHCP.

### A bridge to the network

A virtual machine is next to the machine in the network when the network card is part of a bridge. `bridge = "br0"` under `[network]` in `machine.toml` does that. The bridge takes over the hardware address of the card, so the machine keeps its address.

Docker drops packets that aren't for its containers. Packets from a bridge normally don't pass Docker's rules, but they do as soon as something loads the module `br_netfilter`, and then the virtual machine is cut off. `/usr/libexec/snakeden/let-bridge-through` puts a rule for each bridge with a network card into Docker's chain `DOCKER-USER`. It runs after each start of Docker, and the agent runs it when it makes a bridge.

### A virtual machine with a disk that exists

A `[[vm]]` in `machine.toml` with `from` does all of this. By hand, attach a disk on a pool (zvol) by its path. Try the move with a clone, which leaves the original as it is:

```bash
zfs snapshot tank/devbox@try
zfs clone tank/devbox@try tank/devbox-try
incus create --empty --vm devbox -c limits.cpu=4 -c limits.memory=8GiB \
  -c security.secureboot=false -c boot.autostart=true -c boot.host_shutdown_timeout=120
incus config device add devbox disk disk source=/dev/zvol/tank/devbox-try boot.priority=10 io.cache=none
incus config device add devbox network nic nictype=bridged parent=br0 hwaddr=52:54:00:12:34:56
incus start devbox
```

- Without `io.cache=none`, Incus runs a zvol with a cache that ignores when the virtual machine asks for its data to be written. A power cut could then damage the file systems on it.
- Incus always wants a small disk of its own for each virtual machine. It stays empty.
- `security.secureboot=false` is needed for a system that starts without Secure Boot now, or whose bootloader isn't signed by Microsoft.
- The network card can have another name inside than before, `enp5s0` or `enp4s0` depending on the other devices. A system that has settings for a card by name is without a network then. Before the move, change them to the hardware address.
- `incus console devbox` opens the serial console, and `incus console devbox --type=vga` the screen, for which your computer needs `remote-viewer`.

## Shares

`[[share]]` and `[[export]]` in `machine.toml` do this. Underneath, Samba reads `/etc/samba/shares.conf`, and NFS `/etc/exports.d/snakeden.exports`. By hand, this shares a folder of a pool with a user `alice` over Samba, and with one network over NFS:

```bash
useradd --uid 1000 --no-create-home --shell /sbin/nologin alice
smbpasswd -a alice
printf '[media]\n  path = /mnt/tank/media\n  read only = no\n  valid users = alice\n' >> /etc/samba/shares.conf
echo '/mnt/tank/media 192.0.2.0/24(rw,all_squash,anonuid=1000,anongid=1000)' > /etc/exports.d/snakeden.exports
systemctl enable --now smb nfs-server
```

- Samba checks a password. NFS doesn't: whoever has an address in that network can read and write everything in the folder. `all_squash` makes every client the user with the number `anonuid`.
- Use the same number for the user in an app, so that all of them can change each other's files.
- The paths for NFS begin in `/var`, where `/mnt` is too, because a client begins at the root and the kernel can't share the one of this system. `/mnt/tank/media` works as it is written, for clients as well.
- Samba offers SMB 2.1 and newer on port 445 only, and never opens a share to a guest. The shares of `machine.toml` need SMB 3.0, which Windows 8 and everything newer has. NFS offers version 4 only.
- Machines don't show up by themselves in Windows Explorer or Finder. Type the address, such as `\\server\media`.

## Pools from TrueNAS

TrueNAS 25.10 has OpenZFS 2.3.4 up to 25.10.6 and 2.3.9 since 25.10.7. It switches on all features of its version and doesn't set the property `compatibility`. OpenZFS 2.4 opens such a pool without changing its features. It has three new ones, and once they are in use, TrueNAS 25.10 can only read the pool or can't open it at all:

| Feature                | When it starts to matter, once it is enabled                              | An older ZFS then      |
| ---------------------- | ------------------------------------------------------------------------- | ---------------------- |
| `block_cloning_endian` | By itself, with the first cloned block of a pool that has none yet        | Can only read the pool |
| `physical_rewrite`     | Only after `zfs rewrite -P`                                               | Can only read the pool |
| `dynamic_gang_header`  | By itself, when a pool is so fragmented that it needs a large gang header | Cannot open the pool   |

`zpool upgrade` switches on the first two. The third is on only in pools that were made with 2.4, or when somebody switches it on by name.

To keep the way back open until everything works, set the property as soon as a pool arrives:

```bash
zpool import -R /mnt -o cachefile=/etc/zfs/zpool.cache tank
zpool set compatibility=openzfs-2.3-linux tank
```

The property is stored in the pool and stays with it on other systems. `zpool upgrade` then adds only what the file of that name allows, and `zpool status` stops suggesting an upgrade. When you decide to stay, set it to `off` and run `zpool upgrade`. There is no way back from that.

`-R /mnt` is needed. A pool from TrueNAS says that it belongs at `/tank`, and TrueNAS puts `/mnt` in front of that. Here, `/` is read-only, so `/tank` can't be made. The unit that opens the pools at the start does the same.

### Permissions of shares

Folders that TrueNAS shares with Windows or uses for apps have NFSv4 access lists. The ZFS of TrueNAS obeys them. OpenZFS on Linux doesn't: it uses only the plain owner, group and mode. The lists stay on the disk, but no program can see them.

In the test, a user whom a list allowed to read a file was refused. A user whom a list denied could read the file, because its mode allowed it. `chmod` on such files fails with "Operation not permitted".

Before a pool moves, look for shares whose access lists deny somebody something. After the move, make a snapshot, throw the lists away and give each share plain owners and permissions:

```bash
zfs snapshot -r tank/media@before-permissions
zfs set acltype=posix aclmode=discard aclinherit=discard tank/media
chown -R 1000:1000 /mnt/tank/media
find /mnt/tank/media -type d -exec chmod 750 {} +
find /mnt/tank/media -type f -exec chmod 640 {} +
```

Only the snapshot has the lists after that. To get them back, run `zfs rollback tank/media@before-permissions`. It also undoes every change to the files since then.

### Encrypted datasets

TrueNAS keeps the keys in its own settings and not in the pool. Export them there before the machine is replaced. Put the key of `tank/private` into `/var/lib/snakeden/machine/keys/tank/private.key`, readable only for root, and the agent unlocks the dataset after each start. ZFS itself opens a pool without its encrypted datasets. Until they are unlocked, the folder of a locked dataset is an ordinary, empty folder, so an app that has its data there must not start before.

### A disk of a mirror that has died

The pool stays open with the disks that are left, and SnakeDen says which pool misses one. `zpool status tank` shows the missing disk as a long number with the word `UNAVAIL`. Shut the machine down, put a new disk of at least the same size in, start again, and look up the name of the new one with `ls -l /dev/disk/by-id`. Then:

```bash
zpool replace tank NUMBER /dev/disk/by-id/NEW-DISK
zpool status tank
```

Everything on the new disk is lost. The pool copies its data to it, which can take a day. Apps and shares work in the meantime, but nothing may happen to the other disk. TrueNAS 25.10 can still open the pool afterwards.

## Secure Boot

AlmaLinux's bootloader and kernel start with Secure Boot on any computer. The ZFS module isn't signed by AlmaLinux, so the kernel refuses it until the key that signed it is known to the machine: "Key was rejected by service". Everything else works before that, SSH and Docker included.

A person has to do this once per machine, with a screen and a keyboard on it:

1. Run `mokutil --import /usr/share/snakeden/module-signing.der` and make up a password for once.
2. Restart. Press any key within ten seconds when the blue screen appears.
3. Choose "Enroll MOK", "Continue", "Yes", type the password, and choose "Reboot".

This also works before the installation, from any Linux that runs on the machine. Do it before the first update, because an update without a working ZFS counts as broken and the machine goes back. Without Secure Boot, none of this is needed.

An update that is signed with the same key loads ZFS without anybody. One that is signed with another key goes back by itself. So the project needs one key that lasts for years.

## How it is built

`image/Containerfile` starts from a dated image of AlmaLinux and adds the rest. `image/packages.sha256` names every package that comes from its maker instead of AlmaLinux, with its checksum: Docker, Tailscale and sops. The sources of ZFS and Incus are in the `Containerfile` with their checksums. SnakeDen's own program is built from the same commit. Everything else comes from AlmaLinux as it is on that day. That includes packages of EPEL, which AlmaLinux builds again for older processors.

```bash
podman build --file image/Containerfile --tag snakeden-os .
```

Afterwards `rpm-ostree compose build-chunked-oci` packs the same files anew, so that packages that change together are in one layer. Without that, every layer of a build counts as new, and a machine downloads nearly everything for each update. `image/test/build.sh` has the command.

### ZFS and the kernel stay together

ZFS is not part of Linux, so its module has to be built for each kernel. That happens while the image is built. The `Containerfile` reads the version of the kernel from the base, installs the headers of exactly that version, and builds ZFS. If one of these steps fails, there is no new image, and the machines stay on the version that works.

### Every night

The system image workflow runs nightly on `main` and can also be started manually. It builds two images and tests them in virtual machines. Publishing is disabled until you configure the [keys](#keys) and set `PUBLISH_IMAGE` to `true`. A manual run also requires you to select the publish option on `main`. Test runs use disposable module keys. In a release run, only the second image gets the release key for the ZFS module. The first image always uses a separate disposable key so Secure Boot can test rollback when it rejects an untrusted module.

After all proofs pass, an enabled release uses `image/publish.sh` to sign the verified image and push it to `ghcr.io/juandelpueblo/snakeden-os`. A date tag such as `20261223` identifies a release. A second release that day gets `20261223.1`. Machines follow `stable`. The publisher reads the ZFS module certificate from the image and compares it with `IMAGE_MODULE_CERT`. An unreadable, mismatched or throwaway certificate stops publication. The script skips publication when the packages and image sources match the previous release. Setup needs a published den container, which has a separate release process. Check failed nightly runs promptly, since machines get security updates through this workflow.

The proofs go from one version to the next. On `main`, both are built from the same files, on the two newest images of the same release of AlmaLinux. The job `update` also goes from the published version to the new one, as real machines do.

On branches other than `main`, the images of AlmaLinux are pinned in `image/Containerfile`, `image/install/Containerfile` and the workflow. An old one can't be built any more once AlmaLinux has a new minor release, because the packages come from the newest. `renovate.json` lets [Renovate](https://github.com/apps/renovate) open a pull request with newer ones every week, once the owner has installed it for this repository.

The image has these labels:

| Label                              | What it says                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org.opencontainers.image.version` | The version, the same as its tag                                                                                                                        |
| `org.opencontainers.image.created` | When it was built                                                                                                                                       |
| `org.snakeden.kernel`              | The version of the kernel                                                                                                                               |
| `org.snakeden.zfs`                 | The version of ZFS                                                                                                                                      |
| `org.snakeden.security`            | When the newest image was built that closed a hole which AlmaLinux calls critical or important. It doesn't know about Docker, Tailscale, ZFS and Incus. |

### Keys

Publishing is off. It needs two keys, which the owner of the repository has to make. Whoever has the first can load code into the kernel of every machine that knows it. Whoever has the second, and can write to the registry, controls every machine. Make them on a computer that you trust, keep a copy offline, and never put the private halves into the repository.

1. The key for the ZFS module, for Secure Boot:

   ```bash
   openssl req -new -x509 -newkey rsa:3072 -noenc -days 7300 -subj '/CN=SnakeDen modules/' \
     -addext basicConstraints=critical,CA:FALSE -addext keyUsage=digitalSignature \
     -addext extendedKeyUsage=codeSigning,1.3.6.1.4.1.2312.16.1.2 \
     -keyout module.key -out module.pem
   ```

2. The key for the image:

   ```bash
   skopeo generate-sigstore-key --output-prefix image
   ```

3. In the repository on GitHub, open "Settings", "Secrets and variables", "Actions", and save them as secrets: `IMAGE_MODULE_KEY` (`module.key`), `IMAGE_MODULE_CERT` (`module.pem`), `IMAGE_SIGNING_KEY` (`image.private`) and `IMAGE_SIGNING_PASSWORD`.
4. Commit `image.pub` as `image/root/usr/share/snakeden/image-signing.pub`. From then on, the image contains a rule that accepts updates from `ghcr.io/juandelpueblo/snakeden-os` only with this signature.
5. On the same page as the secrets, open "Variables" and add `PUBLISH_IMAGE` with the value `true`. Without it, the workflow only builds and tests.
6. Run "System image" on `main` with the publish option selected, or wait for the next nightly run.
7. After the first time, open the package `snakeden-os` on GitHub, and under "Package settings" change its visibility to "Public". Until then, no machine can download it.

If the key for the image is lost, no machine takes an update any more until a person changes `/etc/containers/policy.json` on it. If the key for the module is lost, a person has to go to each machine with Secure Boot.

The rule for signatures protects updates. The first installation trusts whoever hands over the image.

## Why it is made this way

### AlmaLinux 10

ZFS needs a kernel that it supports. Three bases with bootc were compared, with data from 2026-12-22:

|                                             | AlmaLinux 10                  | CentOS Stream 10        | Fedora 44           |
| ------------------------------------------- | ----------------------------- | ----------------------- | ------------------- |
| Kernels released in twelve months           | 73                            | 120 builds              | 60                  |
| Version of the kernel                       | 6.12 all the time             | 6.12 all the time       | From 6.18 to 7.3    |
| Interfaces for modules                      | Stable within a minor release | Change with new builds  | Change              |
| Time without a ZFS release that supports it | Days, once per minor release  | Broke twice in the year | 45 days and 22 days |
| Dated images                                | Most days, and they are kept  | None since 2024         | None                |
| Updates until                               | 2035                          | 2030                    | June 2027           |

The kernels of AlmaLinux do not come out less often than those of Fedora. The reason to choose it is another one: they all stay on 6.12, and Red Hat keeps the interfaces that modules use stable within a minor release. On Fedora, a new kernel series arrives every few months. Twice in 2026, no release of OpenZFS supported it when Fedora shipped it. The kernel and its security fixes have to wait then.

AlmaLinux also builds a variant for older processors. The normal version 10, like that of Red Hat, needs x86-64-v3, which small Intel processors such as the N5105 and J4125 don't have. Docker's own packages for version 10 need it too and don't start on such a processor, so the image uses Docker's packages for version 9. Docker doesn't test this combination. If it ever breaks, the base for x86-64-v3 and Docker's packages for version 10 are a change of two places.

AlmaLinux calls its bootc images experimental.

### Incus from its source

Incus isn't in AlmaLinux or EPEL. One person builds it for version 10 in a repository on Fedora's Copr, with version 7.0.0 when this was decided and 7.0.2 already out. Copr deletes old builds, so a checksum there stops working some day. The packages that the Incus project recommends are only for Debian and Ubuntu.

The released source of Incus contains the code of everything it needs, so one checksum covers all of it. It builds in about two minutes with the compiler of AlmaLinux. The long-term version gets fixes for years without new functions. QEMU and the UEFI for virtual machines come from AlmaLinux, which also has the option for the screen that Red Hat leaves out.

### What was rejected

- **uCore from Universal Blue.** It is Fedora CoreOS with ZFS, Docker and Tailscale, and it is maintained. It has the problem of Fedora: in August 2026 its builds with ZFS failed for a while after the kernel moved to 7.1, and security fixes had to wait. It also decides on its own what is in it.
- **Ready-made ZFS modules from OpenZFS.** They exist for AlmaLinux and work with every kernel of one minor release. They aren't signed, so Secure Boot refuses them. They are the way out if building from source should fail one day.
- **Debian with packages.** Each machine builds ZFS itself during an update, and there is no way back when that goes wrong. In a test, a kernel without its headers left the machine without its pools, and an app began anew with an empty database.
- **IncusOS.** It is Debian with ZFS and safe updates, made for running Incus. It has no shell, needs x86-64-v3, Secure Boot or a TPM, and no documented way to run Docker on it.
- **XFS for the system disk,** the default of AlmaLinux. It has no snapshots.
- **Anaconda, the installer of AlmaLinux.** Its window can't make this layout of the disk, and it doesn't know how to keep the data of apps. bootc-image-builder's type `anaconda-iso` even erases every disk without a question when it has no settings.

### What the project takes on

- **Somebody has to build.** AlmaLinux published 50 kernels in six months, about two in a week, and new base images on most days. A fix reaches a machine only after this project has built and published it.
- **When ZFS lags behind.** Within a minor release of AlmaLinux, the kernel interfaces stay the same and no wait is expected. A new minor release comes every six months. OpenZFS had its own packages ready one to nine days after the last three. If a build fails, nothing is published and the machines stay on the version before, without security fixes until it works again.
- **How long a base lives.** AlmaLinux 10 gets updates until 2035. The change to version 11 would be an update of the same kind, but nobody has tried one.
- **Things that come from elsewhere.** Docker, Tailscale, sops, ZFS and Incus are pinned with checksums. Somebody or a bot has to raise the versions, and Incus and QEMU matter for security when strangers can use a virtual machine.

## Numbers

Measured in virtual machines with four processors and 6 GB of memory on GitHub's computers. The registry was on the same computer, so the time for a download says little about a real one.

| What                                                      | Result                                                                                       |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Build of the image                                        | About 12 minutes, with packing it anew                                                       |
| Size of the image, compressed                             | 1.4 GB, of which the base is 0.9 GB                                                          |
| Used on the system disk with one version                  | 3.0 GB                                                                                       |
| Download for an update after a week, with another kernel  | 393 MB, and 928 MB before the image was packed anew                                          |
| Restart until SSH answers                                 | 14 to 16 seconds                                                                             |
| Restart into an update until SSH answers                  | 16 to 23 seconds                                                                             |
| Installation on an empty disk                             | 82 to 96 seconds                                                                             |
| System installed again, data kept                         | 92 to 113 seconds                                                                            |
| Back from an update without ZFS or without SSH, by itself | 60 to 84 seconds                                                                             |
| Back from an update that can't start, by itself           | 126 to 132 seconds                                                                           |
| Back from an update that hangs, by itself                 | Three times the wait of 20 minutes. With a wait of 2 minutes in the test, 395 to 401 seconds |
| ISO                                                       | 1.9 GB, built in 5 to 7 minutes, asks its first question after about 30 seconds              |
| Running Debian replaced                                   | 3 to 5 minutes, download and restart included                                                |
| Restart with a virtual machine until SSH answers          | 25 to 26 seconds                                                                             |

## What was tested, and what wasn't

`.github/workflows/image.yml` builds two versions of the image from two images of AlmaLinux and runs one job for each part. Each job has real virtual machines, with KVM. The scripts are `image/test/prove-*.sh`. All of it takes about 40 minutes. For a test run, start the workflow on any branch and leave the publish option off.

| Job            | What it proves                                                                                                                                                                                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `life`         | The layout of the disk, memory, firewall, app and pool, an app from the snapshot of its data, update, going back by hand, installing again with the data kept, a new system disk, a missing pool, one whose first dataset has no folder, disks that the installer refuses, a processor without AVX |
| `update`       | From the published version to the new one and back, with an app and its pool. It says "not tested" as long as nothing is published                                                                                                                                                                 |
| `broken`       | Going back by itself, from an update without ZFS, one without SSH, one that can't start and one that hangs. What the agent says about such a version                                                                                                                                               |
| `vms`          | A virtual machine from the clone of a zvol, on a bridge, next to an app and shares, over a restart of the machine, with Docker's rules active for bridges                                                                                                                                          |
| `shares`       | One folder that an app, SMB and NFS read and write, a wrong password, guests and SMB 1 refused, over a restart and an installation                                                                                                                                                                 |
| `usb`          | The installed system restores files, apps and machine state, checks a manual restic restore and detects damaged backups. Removable disk tests cover interrupted writes, full and damaged exFAT volumes with unrelated files, and refusal to write to NTFS.                                         |
| `machine`      | What the agent makes of `machine.toml`: users, shares, exports, snapshots, network, virtual machines, an encrypted dataset, a missing pool and a UPS                                                                                                                                               |
| `new-vm`       | A new virtual machine from the image of Debian, as the app adds it: its user, address and console, a larger disk, a snapshot, and removing it. What the agent says about processor and memory, compared with `vmstat`, `top` and `free`                                                            |
| `truenas-pool` | A pool from an installed TrueNAS 25.10.10, with an encrypted dataset and access lists                                                                                                                                                                                                              |
| `secureboot`   | Refused and enrolled keys, driven through the screen of MokManager                                                                                                                                                                                                                                 |
| `signed`       | Updates without a signature and with the wrong one are refused, and one with the right one is taken. The script that publishes, against a registry in the test                                                                                                                                     |
| `iso`          | Installation from the ISO, by answering the questions on the screen and with a second stick, installing again with the data kept, and sticks that nobody took out, with UEFI and BIOS                                                                                                              |
| `replace`      | A running Debian replaced, with UEFI and an address from DHCP, and with BIOS and a fixed address. What it refuses before anything changes                                                                                                                                                          |

### Rehearse both moves

In GitHub Actions, run **Rehearsal**. Choose both installation methods, two rounds and the option to include the home server. Both jobs use the same system image and den image. Each starts from a copy of the same Git commit with disposable secrets. The test den uses version `0.1.1`, so both installations must report `snakeden 1 x64`. Compare the agent version, image digests and starting commit in the job summaries.

The USB installer unpacks the layers, so its manifest digest can differ from the registry digest. Each installation checks the image configuration, which includes the checksums of the uncompressed layers. After rollback, the running image must match the exact digest recorded before the update.

- The rented server starts with Debian, Docker and app data. Each installation method runs first with UEFI and then with BIOS. The tests build an app from a private Git project and another from the configuration folder, apply updates and roll back a broken update. After a disk loss, the first round temporarily hides the remote backup. Setup must stop without creating a new den. Once the backup is available, both rounds check the restored database, attachment checksums and den identity. The rescue installation also exercises token replacement and scheduled work.
- The home server starts with TrueNAS 25.10.8. A PC and a virtual machine check shared folders before and after the change to plain permissions. The installer must preserve both pools. The file browser depends on the exact datasets that contain its files. The test reads the original letter from a snapshot of the nested home dataset and checks the live copy through the file browser and SMB. Tests check the apps and shares after restarts, a power cut and a simulated UPS shutdown. In the shared rehearsal, the first ordinary home round also installs the second system image through the main den and goes back, checking the apps, the virtual machine and the shares after each start. Another run removes a mirror disk during writes and verifies the saved files after replacement. Each run reinstalls TrueNAS from its saved settings and checks access again.

Each rehearsal also runs separately once a week. The test network supplies its own GitHub, certificates, DNS and Tailscale control server. Rehearsals use test apps and data. Before a real move, verify the release you will install, your configuration, access to the provider and recovery from your backups.

Not tested:

- Real computers, disks with real errors, and a real UPS.
- A pool of realistic size. Opening it can take minutes, and that counts towards the start.
- Windows and macOS as clients of shares, and Windows in a virtual machine.
- The screen of a virtual machine (`--type=vga`), and a USB device or a graphics card handed to one.
- Tailscale with an account. Only its service and its network device were checked.
- An update to a new minor release of AlmaLinux, months of updates, and a new version of Incus over an old one.
- A registry on the internet. Nothing has been published yet, so the label `org.snakeden.security` has never been compared with a published image either.
- Loss of power while the system writes or updates.
