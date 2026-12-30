# SnakeDen on Debian

SnakeDen can run the apps of a server that has Debian already. Nothing is erased, and Debian stays in charge of its disks, its network, its users and its updates. Later you can move the same apps to a machine with [SnakeDen's own system](system-image.md), because both read the same config repo.

On Debian, SnakeDen installs, updates, undoes and backs up apps, runs automations, and shows logs and how busy the machine is. It also shows which updates of Debian wait, and where the machine differs from the [settings for Debian](#settings-for-debian) in your config repo. It doesn't manage disks, shares or virtual machines, and doesn't install updates of Debian.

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

| Part                           | On Debian                                                                                                                                                                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine.toml`                 | Pools, shares, snapshots, users, the UPS, the network and VMs in it have no effect, and SnakeDen doesn't report them as missing. The [settings for Debian](#settings-for-debian) are compared with the machine. Registries, `docker_socket`, `system_access` and backups of apps work. |
| Ports of apps                  | A port that Docker publishes and that `ports` in `app.toml` doesn't name stays closed, except over Tailscale. SnakeDen only closes ports of its own apps, and never those of other programs. Apps with `network_mode: host` have all their ports open.                                 |
| The way from apps to Tailscale | Open for every app. `tailscale = true` in `app.toml` changes nothing.                                                                                                                                                                                                                  |
| Data of an app before a change | Copied file by file, unless `/var/lib/snakeden` is on btrfs. The app is stopped meanwhile, and the copy takes as much space as the data.                                                                                                                                               |
| Updates of the system          | Debian's own. SnakeDen shows [which ones wait](#updates-of-debian) and when the machine needs a restart. To install security updates automatically, use the package [unattended-upgrades](https://wiki.debian.org/UnattendedUpgrades).                                                 |
| SnakeDen's program             | The page of the machine shows a command when a newer version is ready. Run it on the machine. With [a release key](machines.md#updating-the-agent), the program updates itself instead.                                                                                                |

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

| Setting      | What SnakeDen compares                                                                                                                                                                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages`   | Whether each package is installed, or another one that provides it. Other packages on the machine aren't reported.                                                                                                                                                                      |
| `[updates]`  | With `"security"`, whether Debian looks for security updates and installs them automatically. With `"off"`, whether it installs none.                                                                                                                                                   |
| `[ssh]`      | Whether somebody can sign in with a password, and whether root can sign in. It counts what `sshd -T` says, whichever file has the setting. SnakeDen also reports a `Match` block that allows more than `machine.toml`.                                                                  |
| `[firewall]` | Whether incoming connections are closed, except for SSH, Tailscale, the ports of apps and those in `ports`. The firewall counts as closed only with SnakeDen's own table `inet snakeden_host`, so the rules of another program don't count. `ports` has no effect without this setting. |

Open "Config changes" to see the differences, or run `sudo snakeden machine` on the machine. A setting that `machine.toml` doesn't have is up to Debian, and SnakeDen doesn't report it.

SnakeDen only shows the differences. To remove one, change the machine or change `machine.toml`. If somebody changes the machine manually, SnakeDen shows that and doesn't undo it.

## Updates of Debian

The page of the machine lists the updates under "System": the package, the installed version, the new version, and whether it's a security update. The list comes from the package list that Debian has fetched last, and the page shows how old that is. SnakeDen doesn't fetch a new one, so run `sudo apt update` when the list is too old. With `Update-Package-Lists` in the settings of apt, Debian fetches it every day.

Packages that apt holds back are named too. "Restart needed" appears after an update that Debian marks this way, and after the installation of a newer kernel.

## Next to other containers

SnakeDen leaves containers alone that it hasn't started. Two things can be in the way:

- **An app with the same name.** SnakeDen refuses to install an app while a Compose project with its name runs, and says so. Stop and remove that project first. Copy its data to `/var/lib/snakeden/apps/<app>` before the first install, with the same owners.
- **The network `proxy`.** All apps with an address share it, and it needs the addresses `172.30.255.0/24`. If other containers use a network with this name and other addresses, setup names them.

## Where everything is

| Place                            | What it is                                                            |
| -------------------------------- | --------------------------------------------------------------------- |
| `/var/lib/snakeden`              | Everything that SnakeDen keeps, with the data of all apps             |
| `/var/lib/snakeden/firewall.nft` | The ports that it keeps closed, as the nftables table `snakeden_apps` |
| `snakeden-agent.service`         | SnakeDen's program                                                    |
| `snakeden-ports.service`         | Closes the ports before Docker starts the apps                        |
| `/usr/local/bin/snakeden`        | [The command line](command-line.md)                                   |

## Take SnakeDen off the machine

```bash
sudo snakeden leave
```

The apps go on as ordinary containers, and their data stays. The closed ports stay closed. To open them, run `sudo systemctl disable snakeden-ports.service` and `sudo nft delete table inet snakeden_apps`.

## Troubleshooting

| What you see                                               | What to do                                                                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Docker isn't here or doesn't run                           | Start it with `sudo systemctl start docker`, or install it.                                                |
| Docker has no buildx                                       | Run `sudo apt install docker-buildx-plugin`.                                                               |
| Another program uses port 443                              | Find it with `sudo ss -ltnp`, and stop it. Often it's another Traefik.                                     |
| This machine already runs containers of a project called … | Remove that project where it came from, and install the app again.                                         |
| The machine stays offline                                  | Look at `sudo journalctl -u snakeden-agent`. `sudo snakeden status` shows the address that it connects to. |
| Another program is installing packages now                 | Wait until apt is done. The page shows the updates again within a minute.                                  |
| An installation of packages was interrupted                | Run `sudo dpkg --configure -a`.                                                                            |
| The SSH server is off, so its settings can't be compared   | Start it with `sudo systemctl start ssh`, or remove `[ssh]` from `machine.toml`.                           |

## Next steps

- [Install an app](installing.md)
- [Set up backups](backups.md)
- [Add a server with TrueNAS](truenas.md)
