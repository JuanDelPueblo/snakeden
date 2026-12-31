# SnakeDen on Debian

SnakeDen can run the apps of a server that has Debian already. Nothing is erased, and Debian stays in charge of its disks, its network, its users and its updates. Later you can move the same apps to a machine with [SnakeDen's own system](system-image.md), because both read the same config repo.

On Debian, SnakeDen installs, updates, undoes and backs up apps, runs automations, and shows logs and how busy the machine is. It also shows which updates of Debian wait, and installs them when you agree. The [settings for Debian](#settings-for-debian) in your config repo can name packages, automatic updates, SSH and a firewall. It doesn't manage disks, shares or virtual machines.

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

## What is different from SnakeDen's own system

| Part                           | On Debian                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine.toml`                 | Pools, shares, snapshots, users, the UPS, the network and VMs in it have no effect, and SnakeDen doesn't report them as missing. The [settings for Debian](#settings-for-debian) are compared with the machine. Registries, `docker_socket`, `system_access` and backups of apps work.                                              |
| Ports of apps                  | A port that Docker publishes and that `ports` in `app.toml` doesn't name stays closed, except over Tailscale. SnakeDen only closes ports of its own apps, and never those of other programs. Apps with `network_mode: host` have all their ports open, unless [`[firewall]`](#the-firewall) closes those that `ports` doesn't name. |
| The way from apps to Tailscale | Open for every app. `tailscale = true` in `app.toml` changes nothing.                                                                                                                                                                                                                                                               |
| Data of an app before a change | Copied file by file, unless `/var/lib/snakeden` is on btrfs. The app is stopped meanwhile, and the copy takes as much space as the data.                                                                                                                                                                                            |
| Updates of the system          | Debian's own. SnakeDen shows [which ones wait](#updates-of-debian), installs them when you press the button, and shows when the machine needs a restart. `[updates]` in `machine.toml` makes Debian install security updates automatically.                                                                                         |
| SnakeDen's program             | The page of the machine shows a command when a newer version is ready. Run it on the machine. With [a release key](machines.md#updating-the-agent), the program updates itself instead.                                                                                                                                             |

## Settings for Debian

Four settings in the `machine.toml` of the machine are for Debian. All of them are optional:

```toml
packages = ["restic", "htop"]
ports = ["53/udp"]

[updates]
automatic = "security"

[ssh]
password_login = false
root_login = false

[firewall]
incoming = "closed"
```

| Setting      | What it means                                                                                                                                                                                                          |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages`   | Each package is installed, or another one that provides it. SnakeDen never removes a package, also when you take its name out of the list.                                                                             |
| `[updates]`  | With `"security"`, Debian looks for security updates and installs them automatically. With `"off"`, it installs none. Neither restarts the machine.                                                                    |
| `[ssh]`      | Whether somebody can sign in with a password, and whether root can sign in. It counts what `sshd -T` says, whichever file has the setting. SnakeDen also reports a `Match` block that allows more than `machine.toml`. |
| `[firewall]` | Incoming connections are closed, except for [the ones below](#the-firewall). `ports` has no effect without this setting.                                                                                               |

Open "Config changes" to see the differences and apply them. On the machine, `sudo snakeden machine` shows them and `sudo snakeden apply` applies them.

SnakeDen only changes Debian when somebody applies the differences. If you change the machine manually, SnakeDen shows that and doesn't undo it. A setting that `machine.toml` doesn't have is up to Debian, and SnakeDen doesn't report it.

If you remove `[ssh]`, `[updates]` or `[firewall]` from `machine.toml`, SnakeDen's own files for it still count until you apply the change that removes them. After that, the other settings of the machine count again. For SSH, they can allow passwords or root, so check them first. Taking a name out of `packages` changes nothing on the machine.

### Keep a change of SSH or the firewall

A mistake in these two settings can lock you out. A change of them takes effect immediately, but SnakeDen undoes it after 5 minutes unless you keep it:

1. Leave your SSH session open.
2. Apply the changes.
3. Sign in over SSH in a new window.
4. Press "Keep changes", or run `sudo snakeden keep` on the machine.

A restart of the machine also undoes a change that nobody has kept. This doesn't need SnakeDen's program to run. `sudo journalctl -u snakeden-debian-undo -u snakeden-debian-undo-boot` shows what was undone.

SnakeDen refuses to turn off sign-in with a password, or as root, when no remaining account has a way to sign in. Keys that only `AuthorizedKeysCommand` or a certificate authority knows don't count for this check.

### The firewall

With `incoming = "closed"`, only these connections reach the machine from outside:

- SSH, on the ports where the SSH server listens
- everything over Tailscale, and Tailscale's own port
- the ports that `ports` in the `app.toml` of an app names
- `ports` in `machine.toml`, for programs of the machine and for containers that SnakeDen hasn't started
- `ping` and the other ICMP messages that a network needs, and answers from DHCP

Ports that Docker publishes for other containers close too, so add the ones that you need to `ports` first. Containers and VMs on the machine still reach it. Bridges of Docker, Incus, LXD, LXC, libvirt and Podman count as inside if they have their usual names. A WireGuard server needs its port in `ports`.

The rules are the nftables table `inet snakeden_host`. SnakeDen never changes the tables of Docker, Tailscale or other programs. If the ports of the SSH server change later, SnakeDen shows a difference. Apply it before you restart the SSH server, or the new port stays closed.

To open the machine again, remove `[firewall]` from `machine.toml` and apply the change "Remove the firewall rules of SnakeDen". You have to [keep this change](#keep-a-change-of-ssh-or-the-firewall) too, or the machine closes again after 5 minutes.

## Updates of Debian

The page of the machine lists the updates under "System": the package, the installed version, the new version, and whether it's a security update. The list comes from the package list that Debian has fetched last, and the page shows how old that is. SnakeDen doesn't fetch a new one, so run `sudo apt update` when the list is too old. With `[updates]` set to `"security"`, Debian fetches it every day.

You can install the updates on the same page. SnakeDen keeps the settings files that you have changed, never removes a package, and leaves the kernels from before on the disk. It doesn't restart the machine, but an update of Docker restarts the containers. An installation goes on when SnakeDen's program restarts in the middle. If the machine loses power, the next installation finishes it first.

**Activity** lists each update of Debian under **Changes**, with the versions of its packages before and after. That includes the automatic ones and those that somebody installs with `apt` on the machine. SnakeDen reads them from `/var/log/apt/history.log`. An update appears a few minutes after it ends, or within about a minute if you started it in SnakeDen. An installation that updates nothing, such as `apt install htop`, isn't listed.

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

| Place                                     | What it is                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `/var/lib/snakeden`                       | Everything that SnakeDen keeps, with the data of all apps                                             |
| `/var/lib/snakeden/firewall.nft`          | The ports that it keeps closed, as the nftables table `snakeden_apps`                                 |
| `/etc/nftables.d/snakeden-host.nft`       | [The firewall](#the-firewall) of the machine. `snakeden-host-firewall.service` loads it at the start. |
| `/etc/ssh/sshd_config.d/00-snakeden.conf` | `[ssh]` from `machine.toml`                                                                           |
| `/etc/apt/apt.conf.d/zz-snakeden`         | `[updates]` from `machine.toml`                                                                       |
| `/var/lib/snakeden/machine/apt.log`       | What apt said the last time that SnakeDen used it                                                     |
| `snakeden-agent.service`                  | SnakeDen's program                                                                                    |
| `snakeden-ports.service`                  | Closes the ports before Docker starts the apps                                                        |
| `/usr/local/bin/snakeden`                 | [The command line](command-line.md)                                                                   |

## Take SnakeDen off the machine

```bash
sudo snakeden leave
```

The apps go on as ordinary containers, and their data stays. The closed ports stay closed. To open them, run `sudo systemctl disable snakeden-ports.service` and `sudo nft delete table inet snakeden_apps`.

The settings of Debian stay as well. If the machine has [SnakeDen's firewall](#the-firewall), remove it before you leave, or run `sudo systemctl disable snakeden-host-firewall.service` and `sudo nft delete table inet snakeden_host` afterward.

## Troubleshooting

| What you see                                                 | What to do                                                                                                 |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Docker isn't here or doesn't run                             | Start it with `sudo systemctl start docker`, or install it.                                                |
| Docker has no buildx                                         | Run `sudo apt install docker-buildx-plugin`.                                                               |
| Another program uses port 443                                | Find it with `sudo ss -ltnp`, and stop it. Often it's another Traefik.                                     |
| This machine already runs containers of a project called …   | Remove that project where it came from, and install the app again.                                         |
| The machine stays offline                                    | Look at `sudo journalctl -u snakeden-agent`. `sudo snakeden status` shows the address that it connects to. |
| Another program is installing packages now                   | Wait until apt is done. The page shows the updates again within a minute.                                  |
| An installation of packages was interrupted                  | Run `sudo dpkg --configure -a`.                                                                            |
| Another program is still installing packages on this machine | Wait until apt is done, and try again.                                                                     |
| The machine doesn't start after an update                    | [Start an older kernel](#start-an-older-kernel).                                                           |
| Another file of SSH or apt counts more                       | Remove the setting from the file that the message names.                                                   |
| A change of SSH or the firewall was undone                   | Nobody kept it within 5 minutes. Apply it again, and [keep it](#keep-a-change-of-ssh-or-the-firewall).     |
| The SSH server is off, so its settings can't be compared     | Start it with `sudo systemctl start ssh`, or remove `[ssh]` from `machine.toml`.                           |

## Next steps

- [Install an app](installing.md)
- [Set up backups](backups.md)
- [Add a server with TrueNAS](truenas.md)
