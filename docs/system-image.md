# A system image for machines

This page is about an experiment: a system of its own for machines that SnakeDen looks after, made with [bootc](https://bootc.dev/). It explains how the image works, why it is built this way, what was tested, and what the project takes on by having it. The files are in `image/`, and `.github/workflows/image.yml` builds and tests them.

With bootc, a whole system is a container image. A machine downloads the next version while it runs, restarts into it, and keeps the version before. Nobody installs packages on the machine.

## Recommendation

**The image works. Don't make it the standard yet.** Keep Debian as the system for machines now, with the protections below in the helper. Keep the image as an experiment, and offer it for new machines at home once the conditions are met.

Everything that was asked of it was seen to work in virtual machines: ZFS, a pool from the real TrueNAS 25.10 and back, an update to another kernel, going back by hand and by itself, a new system disk, and Secure Boot.

What the image does better than Debian:

- ZFS is built once, by the project, and tested before a machine gets it. On Debian, each machine builds it during the update, which took about two minutes in the test.
- A version that doesn't work goes back by itself in one to two minutes. In the same test, Debian stayed without its pool, or didn't start at all, until a person chose the older kernel. Debian can be set up to come back from a kernel that can't start, see below, but not from a missing ZFS.
- All machines are the same, and a new system disk is ready in about a minute.

Why it isn't enough yet:

- The project would become the one that delivers security fixes for whole systems, about two kernels a week, and a mistake there reaches every machine. Today Debian does that work for nothing.
- Many faults were found only because everything was tested. greenboot as AlmaLinux ships it never went back by itself. Two units that waited for each other let an app start before its pool. A check of three services was content with one. AlmaLinux calls these images experimental, and more of this kind has to be expected.
- Nothing has run on a real computer, or for longer than an hour.

Most of the safety can be had on Debian for little work:

1. Before a restart, check that ZFS is there for the new kernel: `modinfo -k VERSION zfs`. If not, don't restart.
2. Make the folders of missing pools immutable before Docker starts, as `image/root/usr/libexec/snakeden/guard-pools` does. When the headers for the new kernel were taken away in the test, an app on Debian began anew with an empty database. This protection was tested in the image, not on Debian.
3. Set `compatibility` on each pool that arrives from TrueNAS.
4. Start a new kernel once with `grub-reboot` and `panic=10`, and make it the default only when the machine is healthy. In the test, Debian came back from a kernel that can't start in 47 seconds that way.

The conditions for offering the image:

1. A build every night that publishes only after all proofs have passed, and tells somebody when it fails. Somebody has to react within days.
2. One lasting key for the module, and a signature on the image that the machines check.
3. One real machine that runs it for two months, with data that exists elsewhere too.

The helper hides the difference between the two kinds of systems, so this decision can wait without blocking anything.

## What is in the image

| Part                 | Choice                                                                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Base                 | AlmaLinux 10.3 (`almalinux-bootc`), pinned by digest, in the variant for x86-64-v2                                     |
| ZFS                  | OpenZFS 2.4.5, built from the released source for the kernel of the base                                               |
| Apps                 | Docker 29 with Compose and Buildx                                                                                      |
| Network              | Tailscale, and a firewall with one table of nftables rules                                                             |
| Disks                | smartmontools                                                                                                          |
| Going back by itself | greenboot, with a check of ZFS, the pools, SSH, the firewall and Docker                                                |
| Helper               | A systemd unit that starts `/var/lib/snakeden/bin/snakeden-helper` when it exists. The program itself is not included. |

The image holds no names, keys or passwords. `image/packages.sha256` names every package that doesn't come from AlmaLinux, with its checksum. The base is pinned. greenboot, smartmontools and the tools for the build come from AlmaLinux as they are on that day.

Periphery is not in the image. Its version has to be that of Komodo's Core, so with Periphery inside, every update of Komodo would need a restart of all machines. The helper starts it as a container, like on Debian.

### What can change on a machine

| Folder                                | On a running machine | After an update          | After going back            |
| ------------------------------------- | -------------------- | ------------------------ | --------------------------- |
| `/usr`, and everything else in `/`    | Read-only            | As in the new image      | As in the old image         |
| `/etc`                                | Can be changed       | Changes are carried over | As it was before the update |
| `/var`, with `/home`, `/root`, `/mnt` | Can be changed       | Stays                    | Stays                       |

A change in `/etc` that was made after an update is missing after going back. State of the helper therefore belongs in `/var/lib/snakeden`.

SELinux is on. It stops systemd from starting programs in most of `/var`, so the image gives `/var/lib/snakeden/bin` the type of `/usr/bin`. A program that is written into that folder gets the right type. One that is moved there from another folder keeps its old type, and needs `restorecon`.

### The firewall

From other networks, only SSH and Tailscale's own port are open. Everything is open over Tailscale. Ports that containers publish are closed too, which is different from Docker on Debian. To open one, put a rule on the machine:

```bash
echo 'add rule inet snakeden allowed udp dport 53 accept' > /etc/snakeden/firewall.d/dns.nft
systemctl reload snakeden-firewall
```

Docker replaces the port before the firewall sees it. For a container, name the port that the program in the container listens on.

## How ZFS and the kernel stay together

ZFS is not part of Linux, so its module has to be built for each kernel. On Debian, DKMS does that on the machine itself during an update. If the build fails, apt reports it and the machine stays on the kernel before. If the headers of the new kernel are missing, DKMS skips the build, apt reports success, and the machine starts without its pools.

Here it happens while the image is built. The `Containerfile` reads the version of the kernel from the base, installs the headers of exactly that version, and builds ZFS. If one of these steps fails, there is no new image, and the machines stay on the version that works.

## Pools from TrueNAS

TrueNAS 25.10 has OpenZFS 2.3.4 up to 25.10.6 and 2.3.9 since 25.10.7. It switches on all features of its version and doesn't set the property `compatibility`. OpenZFS 2.4 opens such a pool without changing its features. It has three new ones. `zpool upgrade` switches on the first two. The third is on only in pools that were made with 2.4, or when somebody switches it on by name:

| Feature                | When it starts to matter, once it is enabled                              | An older ZFS then      |
| ---------------------- | ------------------------------------------------------------------------- | ---------------------- |
| `block_cloning_endian` | By itself, with the first cloned block of a pool that has none yet        | Can only read the pool |
| `physical_rewrite`     | Only after `zfs rewrite -P`                                               | Can only read the pool |
| `dynamic_gang_header`  | By itself, when a pool is so fragmented that it needs a large gang header | Cannot open the pool   |

Set the property as soon as a pool arrives, so that nobody enables them by accident:

```bash
zpool import -R /mnt -o cachefile=/etc/zfs/zpool.cache tank
zpool set compatibility=openzfs-2.3-linux tank
```

The property is stored in the pool and stays with it on other systems. `zpool upgrade` then adds only what the file of that name allows, and `zpool status` stops suggesting an upgrade. When the owner decides to stay, set it to `off` and run `zpool upgrade`. There is no way back from that.

`-R /mnt` is needed. A pool from TrueNAS says that it belongs at `/tank`, and TrueNAS puts `/mnt` in front of that. Here, `/` is read-only, so `/tank` can't be made. The unit that opens the pools at the start does the same.

### Permissions of shares

This matters for every Linux without TrueNAS's own ZFS, Debian included. Folders that TrueNAS shares with Windows or uses for apps have NFSv4 access lists. The ZFS of TrueNAS obeys them. OpenZFS on Linux doesn't: it uses only the plain owner, group and mode. The lists stay on the disk, but no program can see them.

In the test, a user whom a list allowed to read a file was refused. A user whom a list denied could read the file, because its mode allowed it. `chmod` on such files fails with "Operation not permitted". The lists were unchanged when the pool was back in TrueNAS, and files written in between had inherited the right ones.

Before a pool moves, look for shares whose access lists deny somebody something, and set plain owners and modes. This is work for a person, and SnakeDen has to say so.

### Encrypted datasets

TrueNAS keeps the keys in its own settings and not in the pool. Export them there before the machine is replaced. The image opens the pool without its encrypted datasets after each start, until `zfs load-key` and `zfs mount -a` have run. Nothing in the image does that yet. Until then, the folder of a locked dataset inside an open pool is an ordinary, empty folder, and an app that has its data there would begin anew. The helper has to hold such apps back.

## Installing

What belongs to one machine arrives with the installation: the key for SSH, the name, and the address that updates come from. Replace `ghcr.io/example/snakeden-os:stable` in these commands with the published image. There is none yet.

### From a USB stick

Build the ISO as root on a computer with podman. It holds the whole system, so the installation needs no network.

```bash
sudo image/install/build-iso.sh snakeden-os ghcr.io/example/snakeden-os:stable .
```

Without more, the installer opens a window. It chooses no disk by itself and can't begin until a person has chosen one.

To install without a screen, copy `image/install/ks.cfg` as `ks.cfg` to a second stick whose file system has the label `OEMDRV`. Fill in the disk, the key and the name first. The installer looks at that one disk only and erases it. The others stay as they are.

Don't use bootc-image-builder's type `anaconda-iso` in its place. Without settings, it erases every disk without a question, pools included.

### On a disk, from another Linux

```bash
sudo podman run --rm --privileged --pid=host --security-opt label=type:unconfined_t \
  --volume /dev:/dev --volume /var/lib/containers:/var/lib/containers --volume "$PWD/key.pub:/key.pub:ro" \
  ghcr.io/example/snakeden-os:stable bootc install to-disk --generic-image \
  --root-ssh-authorized-keys /key.pub \
  --target-imgref ghcr.io/example/snakeden-os:stable /dev/disk/by-id/DISK
```

### In place of a running Debian

This replaces the system of a machine without a screen or a stick, for example a rented one. It wipes `/boot`, and there is no way back.

```bash
apt install podman
podman run --rm --privileged --pid=host --security-opt label=type:unconfined_t \
  --volume /dev:/dev --volume /var/lib/containers:/var/lib/containers --volume /:/target \
  ghcr.io/example/snakeden-os:stable bootc install to-existing-root --acknowledge-destructive \
  --root-ssh-authorized-keys /target/root/.ssh/authorized_keys \
  --target-imgref ghcr.io/example/snakeden-os:stable
mkdir -p /boot/efi/EFI
systemctl reboot
```

The files of Debian are then in `/sysroot`. Network settings are not taken over: the machine asks for an address with DHCP. A provider that needs a fixed address would lose the machine.

### After a new installation

Pools aren't opened by themselves on a new system disk, because the machine doesn't know them. `zpool import` lists them. `-f` is needed when the old system didn't close the pool:

```bash
zpool import -f -R /mnt -o cachefile=/etc/zfs/zpool.cache tank
```

After that, they open at each start. The apps have to be started once, by Komodo or with `docker compose up`. What was only on the system disk is gone, Docker's own volumes included. Apps should keep everything on the pool.

## Updating and going back

SnakeDen decides when a machine updates. The timer of bootc that updates and restarts by itself is off.

| Command                         | What it does                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `bootc upgrade --check`         | Asks the registry. `bootc status --json` then has the update in `status.booted.cachedUpdate`.    |
| `bootc upgrade`                 | Downloads the update, which runs after the next restart, whatever the reason for that restart is |
| `bootc upgrade --download-only` | Downloads it, but a restart doesn't start it until `bootc upgrade --from-downloaded` has run     |
| `bootc rollback`                | Makes the version before run after the next restart                                              |
| `bootc status --json`           | Shows what runs, what waits and what was before                                                  |

`image/fixtures/` has real answers for all of these states. `bootc upgrade --check` doesn't tell with its exit code whether there is an update. After going back, `cachedUpdate` still names the version that the machine just left, so the helper must remember which one that was.

### Apps and pools at the start

Docker starts after the pools are mounted. If a pool is missing, a unit makes the folder where it belongs immutable. An app that has its data there then fails to start, instead of making an empty folder and beginning anew. The other apps start. When the pool is back, start the app again, because Docker doesn't try again by itself. If another pool was open in the meantime, ZFS has forgotten the missing one, and it has to be imported again by name.

The list of pools that ZFS keeps is in `/etc`, which goes back together with the system. The image therefore saves a copy in `/var/lib/snakeden` at each shutdown, and uses it when it's newer. It also notes the names of the pools there. After an update, the new version must open all of them. A pool that was imported without `-o cachefile=/etc/zfs/zpool.cache` is open only until the next restart, and isn't missed then.

SSH waits until the pools are open. That order comes from OpenZFS and is the same on Debian. A pool that takes minutes to open keeps the machine away for that long.

The image itself doesn't start a scrub, which finds silent damage on the disks. The agent does, once a month for each pool in `machine.toml`. It also reads what smartd and the event daemon of ZFS write to the journal, and tells the den about it. What they said in the last 24 hours stays known when the agent restarts.

### An update that doesn't work

greenboot checks the first start of a new version: ZFS loads, SSH, the firewall and Docker each run, and every pool that was there before is there again. If that fails three times, or if the version can't start at all, the machine goes back to the version before by itself. `status.rollback` then names the broken version, and nothing is staged. The journal has the reason, unless the version couldn't start.

The check judges only a version that has never been healthy on the machine. Otherwise a broken data disk would make a good system restart again and again.

As AlmaLinux ships greenboot 0.16.6, it never goes back. Its bootloader part is written at the installation, so greenboot can't be added by an update later. Two additions in the image make it work:

- greenboot notes at a shutdown that an update comes next, but nothing made it do so. Version 0.16.7 corrects this.
- greenboot counts failed starts only after its check has failed once. A version with a kernel that can't start never gets that far, so the machine would try it forever. The image sets the counter before the first start.

One case is left: a version that starts but hangs before the check runs. It waits for a person.

`/etc` goes back too, to how it was before the update. `/var` and the pools stay as they are. An app that changed its database after the update still has the changed one.

## Secure Boot

AlmaLinux's bootloader and kernel start with Secure Boot on any computer. The ZFS module isn't signed by AlmaLinux, so the kernel refuses it until the key that signed it is known to the machine: "Key was rejected by service". Everything else works before that, SSH and Docker included.

A person has to do this once per machine, with a screen and a keyboard on it:

1. Run `mokutil --import /usr/share/snakeden/module-signing.der` and make up a password for once.
2. Restart. Press any key within ten seconds when the blue screen appears.
3. Choose "Enroll MOK", "Continue", "Yes", type the password, and choose "Reboot".

This also works before the installation, from any Linux that runs on the machine. Do it before the first update, because an update without a working ZFS counts as broken and the machine goes back. Without Secure Boot, none of this is needed.

An update that is signed with the same key loads ZFS without anybody. One that is signed with another key goes back by itself. So the project needs one key that lasts for years. To make one:

```bash
openssl req -new -x509 -newkey rsa:3072 -noenc -days 7300 -subj '/CN=SnakeDen modules/' \
  -addext basicConstraints=critical,CA:FALSE -addext keyUsage=digitalSignature \
  -addext extendedKeyUsage=codeSigning,1.3.6.1.4.1.2312.16.1.2 \
  -keyout module.key -out module.pem
```

Build with `--build-arg MODULE_KEY=lasting --secret id=module_key,src=module.key --secret id=module_cert,src=module.pem`. Without that argument, the build makes a key that nobody keeps. Whoever has the key can load code into the kernel of every machine that knows it. Keep it out of the repository and in a secret that only the build of a release can read.

## Numbers

Measured in virtual machines with four processors and 6 GB of memory on GitHub's computers. The registry was on the same computer, so the time for a download says little about a real one.

| What                                                     | Result                                                    |
| -------------------------------------------------------- | --------------------------------------------------------- |
| Build of the image                                       | About 7 minutes, half of it for ZFS                       |
| Size of the image, compressed                            | 1.1 GB, of which the base is 0.9 GB                       |
| Used on the system disk with one version                 | 2.1 GB                                                    |
| Download for an update after a week, with another kernel | 646 MB, of which about 410 MB are changes in the base     |
| Restart until SSH answers                                | 11 to 21 seconds, once 125 seconds without a known reason |
| Restart into an update until SSH answers                 | 16 to 22 seconds                                          |
| Installation on an empty disk                            | 45 to 81 seconds                                          |
| Pool and app back on a new system disk                   | 6 to 9 seconds after `zpool import`, with two commands    |
| Back from an update without ZFS, by itself               | 59 to 78 seconds, and 78 without SSH                      |
| Back from an update that can't start, by itself          | 125 to 131 seconds                                        |
| ISO                                                      | 1.9 GB, built in 6 to 8 minutes, installed in 2 minutes   |
| Running Debian replaced by the image                     | 68 to 133 seconds, download and restart included          |

An update is large because every layer that was built again counts as new, even with the same content. The layer with Docker and Tailscale is one of them. `rpm-ostree compose build-chunked-oci` could make it smaller. That was not tried.

The same test with Debian 13, on the same computers:

| What                                             | Result                                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| ZFS 2.3.9 and Docker added to a new Debian       | 155 to 242 seconds, 237 MB                                                                       |
| Update of the kernel                             | 144 to 221 seconds and about 130 MB, of which ZFS took about two minutes                         |
| Restart until SSH answers                        | 11 to 15 seconds                                                                                 |
| Used on the system disk                          | 2.0 GB                                                                                           |
| Kernel without a ZFS module, its headers missing | apt reports no error. No pool, and the app starts with empty data                                |
| ZFS doesn't build for the new kernel             | apt reports an error. The machine keeps the kernel before, with pool and app                     |
| Kernel that can't start                          | Nothing goes back. With `panic=10` and `grub-reboot` set up before, back by itself in 47 seconds |

## Why AlmaLinux 10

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

## What was rejected

- **uCore from Universal Blue.** It is Fedora CoreOS with ZFS, Docker and Tailscale, and it is maintained. It has the problem of Fedora: in August 2026 its builds with ZFS failed for a while after the kernel moved to 7.1, and security fixes had to wait. It also decides on its own what is in it.
- **ZFS modules from Universal Blue for version 10.** They were dropped in October 2026.
- **Ready-made modules from OpenZFS.** They exist for AlmaLinux and work with every kernel of one minor release. They aren't signed, so Secure Boot refuses them. They are the way out if building from source should fail one day.
- **bootc on Debian.** bootc isn't part of Debian. The projects that combine them compile bootc themselves, one of them with changes of its own, and none has ZFS.
- **IncusOS.** It is Debian with ZFS and safe updates, made for running Incus. It has no shell, needs x86-64-v3, Secure Boot or a TPM, and no documented way to run Docker on it.
- **Debian with ZFS for the system disk too.** A snapshot before each update would make going back possible without any image. It keeps DKMS on the machine, and starting from ZFS with Secure Boot has to be arranged by hand. It was only read about.
- **Periphery and the helper inside the image.** Both have to follow Komodo and the den, not the system.

## What the project takes on

- **Somebody has to build.** Until now, Debian built every security fix and each machine fetched it. With an image, a fix reaches a machine only after this project has built and published it. AlmaLinux published 50 kernels in six months, about two in a week, and new base images on most days. A build that nobody looks at for a month leaves all machines a month behind.
- **How fast.** AlmaLinux ships a fix, the base image follows on most days within a day, the build takes about seven minutes and all proofs about half an hour. A workflow can do that every night. It is only as good as the proofs, because the result reaches every machine.
- **When ZFS lags behind.** Within a minor release of AlmaLinux, the kernel interfaces stay the same and no wait is expected. A new minor release comes every six months. OpenZFS had its own packages ready one to nine days after the last three. If a build fails, nothing is published and the machines stay on the version before, without security fixes until it works again.
- **How long a base lives.** AlmaLinux 10 gets updates until 2035. The change to version 11 would be an update of the same kind, but nobody has tried one.
- **Things that come from elsewhere.** Docker, Tailscale and ZFS are pinned with checksums. Somebody or a bot has to raise the versions. Docker's packages for version 9 on version 10 are a combination that only this project tests.
- **A registry.** Every machine downloads its system from there. Whoever can write to it controls all machines. The image isn't signed yet, and a release would need that.
- **A signing key**, if machines use Secure Boot. When it's lost, a person has to go to each machine.
- **Two kinds of machines.** Rented servers and existing machines stay on Debian, so everything has to work on both.

## Virtual machines later

QEMU is part of AlmaLinux and adds 19 MB to the download. Incus isn't in AlmaLinux or EPEL. One person builds Incus 7 for version 10 in a repository on Fedora's Copr, which adds about 35 MB, and its packages can be installed on this base. Whether they work was not tested. The packages that the Incus project recommends are only for Debian and Ubuntu. So Incus would mean trusting that one person, or building it here as well.

libvirt comes with AlmaLinux and adds 106 MB together with QEMU. On Debian 13, Incus is part of the system.

## What was tested, and what wasn't

`.github/workflows/image.yml` builds two versions of the image from two base images a week apart and runs one job for each part. Each job has real virtual machines, with KVM. The scripts are `image/test/prove-*.sh`. The workflow runs every Monday and by hand, which GitHub allows only once the file is on the main branch. It takes about half an hour and publishes nothing. `FIRST` and `SECOND` in the workflow and `BASE` in the `Containerfile` name the bases. Raise them together to test a newer one. All seven jobs passed their proofs on 2026-12-22 with the image of commit `13a2c3d` (run 51177036289). The job `debian` was marked as failed there, because a picture could not be uploaded afterwards.

| Job          | What it proves                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------- |
| `life`       | ZFS, app and pool, firewall, update, going back by hand, new system disk, missing pool, a processor without AVX |
| `broken`     | Going back by itself, from an update without ZFS, one without SSH and one that can't start                      |
| `truenas`    | A pool from an installed TrueNAS 25.10.10, used in the image, and back in TrueNAS                               |
| `secureboot` | Refused and enrolled keys, driven through the screen of MokManager                                              |
| `iso`        | Installation from the ISO, with UEFI and BIOS                                                                   |
| `takeover`   | A running Debian replaced by the image, with UEFI and BIOS                                                      |
| `debian`     | The same life with Debian and packages                                                                          |

Not tested:

- Real computers, and disks with real errors.
- A pool of realistic size. Opening it can take minutes, and that counts towards the start.
- Shares through Samba or NFS. The image has neither.
- Tailscale with an account. Only its service and its network device were checked.
- Periphery with a Core, and the real helper.
- An update to a new minor release of AlmaLinux, or months of updates.
- A registry on the internet, and signed images.
- Virtual machines on it.
- A version that starts and then hangs.
- Choosing the disk by hand in the window of the installer.
