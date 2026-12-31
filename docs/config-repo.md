# The config repo

One private repository on GitHub says what runs on which machine. SnakeDen installs what is on its branch `main`, and nothing else. [How the agent runs apps](apps.md) explains what happens on the machine. This page describes the folders and files in it, every setting, and what the checks refuse. `src/config` reads and checks them.

You don't have to write an app by hand. [Installing apps](installing.md) explains how SnakeDen does that from its catalog or from a Compose file that you paste.

## Folders

```
.sops.yaml                      which key encrypts the secrets of which machine
home/machine.toml               the machine "home"
home/secrets.env                passwords that the machine itself needs, encrypted
home/backup.env                 the password of its backups, encrypted
home/backup/rclone.conf         the sign-in for a backup with rclone, encrypted
home/photos/compose.yaml        the app "photos" on it, a normal Compose file
home/photos/app.toml            what SnakeDen has to know beyond Compose
home/photos/traefik.yaml        the web addresses of the app
home/photos/secrets.env         passwords and keys, encrypted
home/photos/secrets/push.json   a secret that the app reads as a file, encrypted
home/photos/settings.yaml       any other file that the Compose file mounts
```

A folder at the top is a machine when it has a `machine.toml`, which may be empty. A folder in it is an app when it has a `compose.yaml`. The folder `backup` is for the settings of backups, so no app can have that name. All other files of an app are optional. SnakeDen ignores other folders and files at the top, so there is room for notes and workflows.

The name of the folder is the name of the machine or the app everywhere. It has lower case letters, digits and single dashes, and 40 characters at most. The Compose project has the name of the app. Leave `name:` out of the Compose file, or write the same name.

## Machine keys

Use the public age key that setup generates for each machine. If you prepare the configuration before installing SnakeDen, create a separate X25519 key for each machine. Some versions of `age-keygen` default to a hybrid key that SOPS accepts but SnakeDen setup cannot import.

Install age on a trusted computer. In Bash, choose a new filename outside the repository for each machine. For the machine named `home`, run the following commands.

```bash
key="$HOME/home.key"
if age-keygen --help 2>&1 | grep -q -- '-pq'; then
  age-keygen -pq=false -o "$key"
else
  age-keygen -o "$key"
fi && age-keygen -y "$key"
```

Stop if the file already exists or the command fails. The public key starts with `age1` and has 62 characters. Put it in `.sops.yaml`. Save the private key from `home.key` in your password manager before encrypting anything. Keep using that private key for recovery. You can add separate recipients for recovery.

## A small example

A machine with a pool named `tank`, and one app with a database and a web address:

`.sops.yaml`

```yaml
creation_rules:
  - path_regex: ^home/(backup(\.env|/[^/]+)|([^/]+/)?secrets(\.env|/[^/]+))$
    age: age1... # the public key of the machine
```

`home/machine.toml`

```toml
pools = ["tank"]
```

`home/photos/compose.yaml`

```yaml
services:
  photos:
    image: ghcr.io/example/photos:2.4.1
    restart: on-failure
    environment:
      TZ: ${TZ}
      DATABASE: postgres://photos:${DB_PASSWORD}@database/photos
    volumes:
      - ${APP_CACHE}:/cache
      - /mnt/tank/photos:/originals
    networks: [default, proxy]
    labels:
      homepage.name: Photos
      homepage.group: Media
      homepage.icon: immich.png

  database:
    image: postgres:18.2
    restart: on-failure
    environment:
      POSTGRES_USER: photos
      POSTGRES_PASSWORD: ${DB_PASSWORD}
    volumes:
      - ${APP_DATA}/database:/var/lib/postgresql

networks:
  proxy:
    external: true
```

`home/photos/app.toml`

```toml
updates = "auto"
needs = ["/mnt/tank"]
```

List the exact filesystems the app needs. Run `findmnt -n -o TARGET -T /mnt/tank/photos` while the storage is available. SnakeDen may show `/mnt` as `/var/mnt`. If `photos` is a separate dataset mounted at `/mnt/tank/photos`, use `needs = ["/mnt/tank/photos"]` instead. Mounting the parent pool alone would leave the app looking at an empty folder.

Use `restart: on-failure` for the long-running services in an app that depends on these mounts. Docker retries crashes, but waits for SnakeDen to check the mounts at startup. Use `snakeden stop photos` to keep the app stopped across restarts.

`home/photos/traefik.yaml`

```yaml
http:
  routers:
    photos:
      rule: Host(`photos.example.com`)
      service: photos
  services:
    photos:
      loadBalancer:
        servers:
          - url: http://photos:3000
```

`home/photos/secrets.env`, before you encrypt it

```
DB_PASSWORD=your-long-random-password
```

## compose.yaml

It is a normal Compose file, so `docker compose` can run it without SnakeDen. The agent gives it these variables:

| Variable                   | Value                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `APP_DATA`                 | The folder for data that must not get lost. An update copies it first, and backups include it.                           |
| `APP_CACHE`                | The folder for data that the app can make again. It is in no copy and no backup.                                         |
| `APP_SECRETS`              | The folder with the decrypted files from `secrets/`. Mount single files from it, for example `${APP_SECRETS}/push.json`. |
| `TZ`                       | The time zone of the machine                                                                                             |
| `MACHINE`                  | The name of the machine                                                                                                  |
| `RENDER_GROUP`             | The numeric ID of the `render` group, from `/etc/group` or `/usr/lib/group`. Omitted if neither file defines it.         |
| The names in `secrets.env` | Their values                                                                                                             |

Keep these things in mind:

- An image needs an exact version, or a digest. `latest`, `stable` and a bare `17` lead to another image tomorrow, and then nobody can go back to the one of today. With both, as in `traefik:v3.7.1@sha256:…`, the digest counts and the version is for people.
- SnakeDen finds newer versions itself. [New versions of apps](architecture.md#new-versions-of-apps) says how it compares them. With a digest behind the version, such as `:1.4.2@sha256:…`, it also finds a version that was built again.
- An image that begins with `local/` comes from no registry. The machine builds it, as a [`[[build]]` in `app.toml`](automations.md#build-an-image-on-the-machine) says, from the repo of a project or from a folder of the app.
- Mount every folder that the image declares as a volume. Docker otherwise makes a volume without a name for it, and the checks can't see that. `docker image inspect` lists them under `Volumes`. For a folder that the app doesn't need, use `tmpfs`.
- The network `proxy` is on every machine. Traefik reaches an app there by the name of its service, and apps reach each other. Leave a database out of it, so that only its own app can reach it.
- `proxy` is `172.30.255.0/24`. Traefik can have the fixed address `172.30.255.2` for apps that trust only their proxy. All other addresses come from `172.30.255.128/25`.
- The network `den` is only for Traefik and SnakeDen itself. [The network `den`](#the-network-den) has the lines.
- The agent makes the folders that you mount from `APP_DATA` and `APP_CACHE`. A new folder begins as Docker begins a new volume: with the files that the image has at that place, and with their owners and rights. If `app.toml` has an `owner`, or the service that mounts the folder has a `user` with numbers, everything in the folder belongs to that user instead. An empty folder belongs to the user of the image, if that is a number. Otherwise it belongs to root.
- The labels `homepage.name`, `homepage.group`, `homepage.icon`, `homepage.description` and `homepage.href` set the default appearance of an app in SnakeDen. They use the labels and icon names from [Homepage](https://gethomepage.dev/). Use [Edit Home](interface.md#the-tiles-on-home) to change the layout across devices without editing the labels.

### The network `den`

Traefik ends the encryption and speaks to SnakeDen without it. In a network that both share with other apps, somebody who breaks into one of those apps could pose as SnakeDen there, and read your password. So SnakeDen has a network of its own, with nobody but Traefik. The agent makes it, and setup writes everything below by itself.

If your files are from before that, the checks say so, and the machine takes no new version of SnakeDen until you have changed them. The old one goes on running. Change them in this order:

1. Add the network to the `compose.yaml` of Traefik, next to `proxy`. The address has to be this one, because SnakeDen believes only what comes from there.

   ```yaml
   services:
     traefik:
       networks:
         proxy:
           ipv4_address: 172.30.255.2
         den:
           ipv4_address: 172.30.254.2

   networks:
     proxy:
       external: true
     den:
       external: true
   ```

2. In the `compose.yaml` of SnakeDen, replace `proxy` with `den`. For a [home den](home-den.md), Traefik on its machine needs the same lines, and SnakeDen changes the file of the home den with its next version after that.

   ```yaml
   services:
     snakeden:
       networks: [den]

   networks:
     den:
       external: true
   ```

3. Update Traefik first, and SnakeDen after that. In the other order, nobody can open SnakeDen until Traefik has its update.

SnakeDen can't reach other apps by the name of their service then. If ntfy runs on the same machine, give SnakeDen its web address, such as `NTFY_URL: https://ntfy.example.com`. To keep the messages on the machine even if that name leads somewhere else, add `extra_hosts: ["ntfy.example.com:172.30.254.2"]` to the service of SnakeDen. Don't add SnakeDen to `proxy` for it, not even as a second network: that opens the hole again.

A home den reaches the main den over Tailscale, so it also has a network of its own [for the way out](#the-way-to-tailscale). Nobody else is in there. The main den needs none, because the machines and the home den connect to it. The exception is an ntfy that only answers over Tailscale on another machine.

## app.toml

| Key              | Meaning                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `updates`        | `"auto"` installs small new versions without asking, as far as [SnakeDen can prove that they are](architecture.md#which-versions-count). `"ask"` waits for you. Default `"ask"`.                                                                                                                                                                                              |
| `name`           | The name in SnakeDen. Without it, the label `homepage.name` counts, and then the name of the folder.                                                                                                                                                                                                                                                                          |
| `ports`          | Ports that the firewall opens for this app, such as `["53/udp", "8000-8010/tcp"]`. Write the port in the container. The firewall then opens the port of the machine that leads there, and nothing of another app: with `"8081:80"` in the Compose file, `["80/tcp"]` opens 8081. `[]` keeps them closed on purpose: only devices in Tailscale reach the published ports then. |
| `tailscale`      | `true` lets the app reach other devices in Tailscale, see [below](#the-way-to-tailscale). Default `false`.                                                                                                                                                                                                                                                                    |
| `needs`          | Mount points that must be there before the app starts, such as `["/mnt/tank"]`. Without them, Docker would make an empty folder, and the app would start anew in it.                                                                                                                                                                                                          |
| `owner`          | Who owns new folders in `APP_DATA` and `APP_CACHE`, as numbers of the user and the group, such as `"1000:1000"`. Default: [as each service needs it](#composeyaml).                                                                                                                                                                                                           |
| `backup`         | `false` leaves the app out of the [backups](backups.md). Default `true`.                                                                                                                                                                                                                                                                                                      |
| `provides`       | What the app does for the others of its machine: `"login"` or `"dns"`. [A login and DNS for your apps](services.md#use-another-app-for-it) explains both.                                                                                                                                                                                                                     |
| `middleware`     | Only with `provides = "login"`, and needed there: the middleware in its `traefik.yaml` that asks for the login                                                                                                                                                                                                                                                                |
| `[[job]]`        | Something that the app does now and then, see below                                                                                                                                                                                                                                                                                                                           |
| `[[build]]`      | An image that the machine makes from the code of a project. See [Automations](automations.md#build-an-image-on-the-machine).                                                                                                                                                                                                                                                  |
| `[secret_files]` | Who owns a file from `secrets/`, such as `"push.json" = "1000:1000"`. Default root, and only the owner can read it.                                                                                                                                                                                                                                                           |

A job runs a command in the container of a service, while the app goes on:

```toml
[[job]]
name = "Clean up"
service = "photos"
command = "photos clean --older-than 30d"
schedule = "0 4 * * *"
```

Without `command`, `service` is a service with `profiles: ["job"]`, which gets a container of its own for each run and doesn't start with the app.

`schedule` has the five fields of cron, in the time zone of the machine: minute, hour, day, month, weekday. Without it, the job runs only when somebody presses its button. With `repo` and `ref`, it runs when a project has a new version. `enabled = false` turns it off. SnakeDen can write all of this for you. [Automations](automations.md) explains all of that.

### The way to Tailscale

An app can't reach other devices in Tailscale. To them, everything that leaves a container has the address of the machine, so an app that somebody broke into could use all that is open only over Tailscale. Devices in Tailscale can still open the app, and the app reaches the internet, your network and the names that Tailscale gives to devices.

If an app needs other devices, for example Traefik with an address that leads to another machine, write `tailscale = true` in its `app.toml`. The way out is a network that only this app has. A service that is in `proxy` or `den` too needs `gw_priority`, or Docker could send everything through `proxy`:

```yaml
networks:
  default:
    gw_priority: 1
  proxy: {}
```

An app with `network_mode: host` reaches every device in any case. The checks warn about it until `tailscale = true` says that this is right.

## traefik.yaml

It is a normal file for the [file provider](https://doc.traefik.io/traefik/providers/file/) of Traefik, with the routers, services and middlewares of one app. The agent copies it to `/var/lib/snakeden/traefik/<app>.yaml`, and Traefik watches that folder.

- Traefik reads the files of all apps as one. So names of routers, services and middlewares must differ between apps, and an app can use the middleware of another one by its name. Put what many apps share into the folder of Traefik itself.
- "Access" in the settings of an app reads and writes [who can open it](services.md#choose-who-can-open-an-app) here.
- After each update, the agent asks Traefik for every address that leads to a service of the app. An address that leads elsewhere, for example to a VM, doesn't count for the health of the app.
- Leave out the templates of Traefik, such as `{{ env "NAME" }}`. The checks can't read them.
- Leave out `sniStrict`. With it, no address answers until there is a certificate, and every new app looks broken until then.

Traefik is an app too. It mounts `/var/lib/snakeden/traefik` read-only, which is the only folder of SnakeDen that an app may mount by its path. Write this path on [TrueNAS](truenas.md) too, where the folder is somewhere else. SnakeDen puts the right one in its place.

## Secrets

Values are in `secrets.env`, one `NAME=value` on each line. Write each value exactly as it is, without quotes. The agent makes sure that Compose gets it unchanged, also with spaces or `$` in it. Encrypt the file with [SOPS](https://github.com/getsops/sops):

```bash
sops encrypt --in-place home/photos/secrets.env
```

SOPS leaves the names readable, so the checks can tell when one is missing. It also encrypts comments.

A secret that an app reads from a file goes into `secrets/`. Encrypt it as a whole, whatever format it has:

```bash
sops encrypt --input-type binary --output-type binary --in-place home/photos/secrets/push.json
```

`.sops.yaml` names the public key of age for each machine. Each machine has a key of its own and can open only its own secrets.

`secrets.env.example` may list the names with empty values, for whoever fills them in. It isn't encrypted, so a value in it is an error.

## machine.toml

Everything is optional. What is missing stays as the system has it. On Debian, SnakeDen installs [the packages for a setting](debian.md#pools-shares-network-and-vms) when you apply it.

| Key                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pools`             | ZFS pools that have to be open before apps start, such as `["tank"]`. Each one is at `/mnt/<name>`.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `docker_socket`     | Apps that may control Docker. Whoever controls Docker controls the machine.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `system_access`     | Apps that may reach out of their containers: into folders such as `/` or `/etc`, to a disk, or with `privileged`. Whoever controls such an app controls the machine. An app in `docker_socket` may do that too.                                                                                                                                                                                                                                                                                                |
| `ports`             | Ports of the machine itself that the firewall opens, such as `["22/tcp"]`. SnakeDen opens those for apps and shares by itself. On Debian, this needs `[firewall]`.                                                                                                                                                                                                                                                                                                                                             |
| `packages`          | Only on Debian: packages that have to be installed, such as `["restic"]`. [Settings for Debian](debian.md#settings-for-debian) explains this and the next three.                                                                                                                                                                                                                                                                                                                                               |
| `[updates]`         | Only on Debian: `automatic`, which is `"security"` or `"off"`, and `snapshots`, the number of [older systems](debian.md#older-systems) that stay                                                                                                                                                                                                                                                                                                                                                               |
| `[ssh]`             | Only on Debian: `password_login` and `root_login`, each `true` or `false`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `[firewall]`        | Only on Debian: `incoming = "closed"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `[network]`         | A fixed address: `address` with the size of the network, such as `"192.0.2.10/24"`, `gateway` and `dns`. `bridge` is the name of a bridge that holds the address. VMs need it. `nic_offload = false` lets Linux cut and join packets itself, for network cards that hang when they do it.                                                                                                                                                                                                                      |
| `[ups]`             | `shutdown_after`: how many seconds on battery before the machine shuts down                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `[disk_tests]`      | After how many days each disk tests itself again: `short_every`, which is 7 by default, and `long_every`, which is 30. 0 turns that test off. [Tests of disks](machines.md#tests-of-disks) says when they run.                                                                                                                                                                                                                                                                                                 |
| `[[registry]]`      | A registry with private images: `host` and `user`                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `[[group]]`         | `name` and `gid`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `[[user]]`          | `name`, `uid` and `groups`. The first group owns what the user makes.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `[[snapshots]]`     | `dataset`, `schedule` as for a job, and `keep`, the number of snapshots that stay. `children = true` includes the datasets below it.                                                                                                                                                                                                                                                                                                                                                                           |
| `[[share]]`         | A folder for computers over SMB: `name`, `path`, `users`, and `writable`, which says who can change files: `true` for all of them, a list such as `["sam"]` for some, and `false` for nobody, which is the default. The others can only read. The rights of the folder count too: people need its group, and the group has to be able to write. `clients` lists the addresses and networks that may use it. Without it, that is the network that the machine has its fixed address in. Tailscale always works. |
| `[[export]]`        | A folder over NFS: `path`, `client`, which is an address, a network, or a list of these, and `user`. Anyone with such an address can open the folder, without a password. Everything that a client does counts as done by that user. `writable = false` lets the clients only read. The same folder can be a `[[share]]` too.                                                                                                                                                                                  |
| `[[vm]]`            | `name` with at least one letter, `cpus`, `memory` such as `"16GiB"`, `disk`, `mac`, and `autostart`, which is `true` by default. `disk` is a ZFS volume such as `"tank/vms/dev"`, or the path of a raw disk file. `from = "tank/old/dev@move"` makes the disk from a snapshot when it isn't there yet, and leaves the old one as it is. For a new disk, see [below](#new-vms).                                                                                                                                 |
| `[[backup.target]]` | A place for backups: `name`, `kind`, `path`, `schedule` and more. [Backups](backups.md#settings) explains them all.                                                                                                                                                                                                                                                                                                                                                                                            |
| `[[backup.folder]]` | A folder of a pool that gets a backup: `path`, and `to`, the names of the targets                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `[[backup.vm]]`     | A VM whose disk is copied to another pool: `name`, `to`, which is a dataset such as `"vault/vms"`, `schedule`, and `keep`, which is 7 by default                                                                                                                                                                                                                                                                                                                                                               |

An example with everything except the settings for Debian:

```toml
docker_socket = ["watcher"]
system_access = ["monitor"]
ports = ["22/tcp"]
pools = ["tank", "vault"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["1.1.1.1"]
bridge = "br0"

[ups]
shutdown_after = 300

[disk_tests]
short_every = 7
long_every = 30

[[registry]]
host = "ghcr.io"
user = "octocat"

[[group]]
name = "family"
gid = 1000

[[user]]
name = "sam"
uid = 1000
groups = ["family"]

[[snapshots]]
dataset = "tank/photos"
schedule = "0 3 * * *"
keep = 28

[[share]]
name = "Photos"
path = "/mnt/tank/photos"
users = ["sam"]
writable = true

[[export]]
path = "/mnt/tank/projects"
client = "192.0.2.20"
user = "sam"

[[vm]]
name = "dev"
cpus = 4
memory = "16GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:56"

[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups/home"
schedule = "0 2 * * *"

[[backup.folder]]
path = "/mnt/tank/photos"
to = ["Vault"]

[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "30 3 * * *"
```

The passwords for it are in `secrets.env` next to `machine.toml`. `REGISTRY_PASSWORD_GHCR_IO` belongs to the registry `ghcr.io`, and `SHARE_PASSWORD_SAM` to the shares of `sam`. The backups have their own file, `backup.env`, with `BACKUP_PASSWORD` in it.

### Restored VM disks

When you [restore a VM to a new disk](backups.md#restore-a-vm-to-a-new-disk), SnakeDen records the old volume as `previous_disk` and its backup dataset as `previous_backup` in `[[vm]]`. Leave both entries in place to use **Switch back** after a restart. The restored volume must already exist, so SnakeDen removes the settings that create or install a disk. Future copies go to a separate dataset in `[[backup.vm]]`.

Switching back clears both entries. If the VM is still selected for backup, it also restores the previous backup destination. Neither action deletes a volume.

### New VMs

These keys of a `[[vm]]` are for a disk that is a ZFS volume:

| Key        | What it does                                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `size`     | The size of the disk, such as `"32GB"` or `"2TB"`. A disk that isn't there is made, and one that is smaller grows. It never gets smaller. `"32GiB"` works too, and is 34.4 GB. |
| `image`    | What a new disk begins with: `"debian-13"`, `"ubuntu-26.04"`, `"ubuntu-24.04"`, `"almalinux-10"` or `"fedora-44"`                                                              |
| `login`    | The user that the image makes at its first start                                                                                                                               |
| `ssh_keys` | A list with the public keys that may sign in as that user                                                                                                                      |
| `iso`      | The path of an ISO file below `/mnt` to install a system from. The VM starts it while its disk is empty. Remove it afterwards.                                                 |

`image`, `login` and `ssh_keys` only count when the disk is made. To change them later, change them in the VM.

A change here waits under "Config changes" until somebody applies it. [Machines](machines.md#the-settings-of-a-machine) explains what the agent does by itself. What is about backups counts as soon as the machine has seen it in Git.

## Checks

Each machine reads a new commit after ten minutes at most, or at once after "Check for changes" under "Config changes". What it finds shows up in two ways:

- **What keeps an app from being installed, or `machine.toml` from being taken over.** Home has it as a problem, a notification tells you, and the page of the app or the machine leads to each line. The machine finds this out with the same checks as before an install. The app that runs stays as it is until you have corrected it.
- **Everything else**, such as a `docker-compose.yml` that nobody looks at, or a mistake in an app that has nothing new in Git. That is only a note under "Config changes".

A machine sees only its own folder and `.sops.yaml`. What is wrong in the folder of a machine that is off shows up when it's on again. When a file of one app can't be read, what follows from it in others isn't told, so there can be more to correct after that.

To find a mistake before you push it, run the same checks on your computer:

```bash
bun src/config/check.ts path/to/the/repo
```

The command prints every problem with its file, its line and what to do. It ends with 1 if there is an error. A warning doesn't stop anything. Use `--secrets-can-wait` while you fill a new repo. It turns missing secret files into warnings. You still need to declare the names used in Compose in `secrets.env.example` with empty values, and set up the matching rules in `.sops.yaml`. An unknown variable or a missing encryption rule is an error.

The checks refuse:

- `build:` in `compose.yaml`, because nothing would say later which version runs. A [`[[build]]` in `app.toml`](automations.md#build-an-image-on-the-machine) does the same, and gives the image a version
- a build from a folder with a file `secrets.env` in it, because the secrets would end up in the image
- volumes that Docker manages, because they are in no snapshot and no backup, and a reinstall deletes them
- an image without an exact version or a digest
- Docker's socket for an app that isn't in `docker_socket`
- for an app that isn't in `system_access`: folders of the system such as `/`, `/etc`, `/var` and `/proc`, `privileged`, rights such as `SYS_ADMIN`, `pid: host`, and devices that could be a disk. Graphics cards, USB sticks for radio, cameras and the like are fine, and so are `/etc/localtime` and `/etc/timezone`
- a key of Compose that the checks don't know, such as `provider`, which would run a program on the machine as root
- `volumes_from`, and `container:` in `network_mode`, `pid` or `ipc`, because they lead to other apps
- a mount of `./` or `${APP_SECRETS}` without `:ro`, and a file from `${APP_DATA}` that Compose itself would read
- folders of SnakeDen and other apps, and paths with `..`
- a published port whose port in the container isn't in `ports`, and one in `ports` that no service publishes
- a service in `proxy` or `den` without a first way out of its own, for an app with `tailscale = true`
- a file, a secret or a variable that the app uses and that isn't there
- secrets that aren't encrypted, or that are encrypted for another machine
- `include`, `extends`, profiles other than `job`, and networks from elsewhere, because the checks can't see behind them
- a router without a service, or a service that Traefik can't reach
- SnakeDen in the network `proxy`, and any other app than Traefik in the network `den`
- a folder below `/mnt` that isn't covered by `needs`
- a backup into the folder that it is of, a copy of a VM in the same pool, and targets without their password or sign-in
- settings that don't exist in `app.toml` and `machine.toml`
- two apps on a machine that provide the same, a login without its middleware, and a machine that asks its own Pi-hole for names

Between the apps of one machine, they also refuse the same port, the same web address, the same name in the networks `proxy` and `den`, and the same name for Traefik.

Docker Compose itself judges the rest of a Compose file. The machine lets it read each one before it installs it. On your computer, `docker compose config --quiet` does the same.

### In GitHub Actions

GitHub can also run the checks for each commit and each pull request. SnakeDen doesn't need that, and `snakeden setup` doesn't add it: in a private repo, GitHub counts the minutes of each run, and many accounts have none or few. If you want it, save this as `.github/workflows/checks.yaml`. Setup did that in earlier versions, and such a file can stay.

```yaml
# Finds mistakes before a machine does. It always uses the newest checks of SnakeDen.
name: Checks

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

jobs:
  config:
    name: Config
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.x
      - name: Get the checks
        run: |
          git clone --quiet --depth 1 https://github.com/JuanDelPueblo/snakeden.git "$RUNNER_TEMP/snakeden"
          cd "$RUNNER_TEMP/snakeden"
          bun install --frozen-lockfile --ignore-scripts
      # Also refuses secrets that aren't encrypted.
      - name: Check machines, apps and secrets
        run: bun "$RUNNER_TEMP/snakeden/src/config/check.ts" .
```

## From Renovate to SnakeDen

Earlier versions of `snakeden setup` used [Renovate](https://github.com/apps/renovate) to find new versions. SnakeDen does that itself now, and both together would propose everything twice. In a config repo from before:

1. Remove the repo from the Renovate app in your [settings on GitHub](https://github.com/settings/installations), or uninstall the app.
2. Close the open pull requests of `renovate[bot]`, and delete their branches.
3. Delete `renovate.json`.
4. Delete `.github/workflows/checks.yaml`, or replace it with the one [above](#in-github-actions). The old one names a commit that only Renovate raised.
5. If you like, take the permissions Pull requests, Commit statuses, Actions and Workflows away from the token of the den. It only needs Contents.

`GITHUB_BOT` in the settings of the den does nothing anymore.

## Why it is built this way

- **One folder for each app.** An app is updated, undone and moved as a whole. Its folder is all that a machine needs for that, and the history of the folder is the history of the app.
- **Files that others know.** Compose, Traefik and SOPS have their own files here, unchanged. You can copy a Compose file from the docs of an app, and you can run everything without SnakeDen. Only what none of them can say is in `app.toml`.
- **Traefik reads files instead of labels.** To read labels, it needs access to Docker, and whoever breaks into it then controls the machine. Traefik is the one program that everybody can reach.
- **Folders instead of volumes.** The agent copies `APP_DATA` in a moment before each update, and puts it back when the update fails. It can't do that for a volume, whose place only Docker knows.
- **Secrets next to the app.** A reinstalled machine needs its key and this repo, and nothing else. The names stay readable, so a commit shows which secret an app got, but not its value.
- **The machine checks, and not GitHub.** A commit can reach `main` without any check before it, so only those on the machine count. A private repo also has few minutes for GitHub Actions, or none.
