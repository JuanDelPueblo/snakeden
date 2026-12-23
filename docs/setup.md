# Set up SnakeDen

One command installs SnakeDen, Komodo and Traefik on a clean Debian machine and sets up HTTPS. You can run it again at any time. It continues where it stopped, and changes nothing when everything is there.

## Prerequisites

- A machine with Debian 12 or later, or Ubuntu 24.04 or later. Another Linux works if it already has Docker 25 or later. You need `sudo` on it.
- An x86-64 processor with AVX, at least 2 GB of memory and 10 GB of free space.
- A domain at Cloudflare, for example `example.com`.
- An account on GitHub for the config repo. This private repository says what runs on your machines.
- Optional: [Tailscale](https://tailscale.com) on the machine, if only your own devices should open SnakeDen.

## 1. Create a Cloudflare token

Traefik uses it to prove to Let's Encrypt that the domain is yours. Skip this step if Traefik is already on the machine, because setup then uses that one with its own certificates.

1. In Cloudflare, open your profile, then API Tokens, and choose Create Token.
2. Use the template "Edit zone DNS". It has the permission Zone, DNS, Edit. Add the permission Zone, Zone, Read.
3. Under Zone Resources, choose your domain.
4. Create the token and keep it for step 4.

## 2. Create the config repo and its token

1. On GitHub, create a private repository without any files, for example `homelab`. If you have one already, use that. Setup only adds files to it.
2. In the settings of your GitHub account, open Developer settings, then Fine-grained tokens, and create a token for this one repository with these permissions:

   | Repository permission | Access         |
   | --------------------- | -------------- |
   | Contents              | Read and write |
   | Pull requests         | Read           |
   | Commit statuses       | Read           |
   | Actions               | Read           |

3. Keep the token for step 4.

Setup can also create the repository. The token then needs access to all repositories and the permission Administration (read and write). SnakeDen and Komodo keep the token that you give to setup, and this one could change or delete every repository that you have. So afterwards, create one as in step 2, run setup again with [a file](#run-it-without-questions) that has it as `SNAKEDEN_REPO_TOKEN`, and delete the first one on GitHub.

## 3. Point the domain at the machine

In Cloudflare, open the DNS records of the domain and add an A record with the name `*` and the address of the machine. Turn its proxy off, so that the record says "DNS only".

- If only your own devices should open SnakeDen, use the Tailscale address of the machine. This command prints it:

  ```bash
  tailscale ip -4
  ```

- Otherwise, use the public address of the machine, and make sure that its ports 80 and 443 can be reached.

## 4. Run setup

1. Download the start script on the machine:

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/JuanDelPueblo/snakeden/main/setup.sh
   ```

   If `curl` is missing, install it first with `sudo apt-get install -y curl`.

2. Start it:

   ```bash
   sudo sh setup.sh
   ```

   It checks the machine and offers to install Docker if it is missing.

3. Answer the questions. A value in square brackets is the default, and Enter accepts it. What you type or paste for a token or a password stays invisible. Setup asks for these things, in this order:
   1. A name for the machine
   2. The domain
   3. Who can open the apps
   4. The Cloudflare token, unless Traefik is there already
   5. The config repo
   6. The token of the config repo
   7. A password for SnakeDen, which can be empty
   8. Whether to move Traefik and Komodo into the config repo, only if [they are there already](#if-traefik-or-komodo-are-there-already)
   9. Whether SnakeDen may install and remove apps, only if Komodo is there already. [What SnakeDen may do in Komodo](#what-snakeden-may-do-in-komodo) explains what that means.

4. Read the plan. Setup has changed nothing until here, except for Docker if you agreed to it.
5. Answer `y` to go on. The end looks like this:

   ```text
   SnakeDen is ready: https://den.example.com
   To see the password, run: sudo grep DEN_PASSWORD /etc/snakeden/secrets/apps/snakeden.env
   ```

6. Open the address and log in. If you left the password empty, the last line of the output is the command that shows the one that setup made.

Komodo is at `https://komodo.example.com`. Its user is `admin`, and this command shows the password:

```bash
sudo grep KOMODO_INIT_ADMIN_PASSWORD /etc/snakeden/secrets/komodo.env
```

## Run it without questions

Every answer can come from a file. Setup still asks for what is missing if it runs in a terminal. Make a file named `answers` that only root can read:

```bash
sudo install -m 600 /dev/null answers
sudo nano answers
```

Fill it in, one answer on each line. Write every value as it is, without quotes around it:

```text
SNAKEDEN_MACHINE=Cloud server
SNAKEDEN_DOMAIN=example.com
SNAKEDEN_CLOUDFLARE_TOKEN=...
SNAKEDEN_REPO=example/homelab
SNAKEDEN_REPO_TOKEN=...
SNAKEDEN_LISTEN=tailscale
SNAKEDEN_INSTALL_DOCKER=yes
```

Then run setup with it, and delete the file afterwards:

```bash
sudo sh setup.sh --yes --answers answers
sudo rm answers
```

| Answer                      | Meaning                                                                                                                                                                                                              |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SNAKEDEN_MACHINE`          | The name of this machine. Its folder in the config repo has the same name in lower case, with dashes instead of spaces. Default: the host name.                                                                      |
| `SNAKEDEN_DOMAIN`           | SnakeDen gets the name `den` below it, and Komodo the name `komodo`                                                                                                                                                  |
| `SNAKEDEN_LISTEN`           | `tailscale` if only devices in your Tailscale network can open the apps, otherwise `everyone`. Default: `tailscale` if Tailscale runs on the machine.                                                                |
| `SNAKEDEN_CLOUDFLARE_TOKEN` | The token from step 1. Not needed if Traefik is there already.                                                                                                                                                       |
| `SNAKEDEN_REPO`             | The config repo as `owner/name`, or the full address of a repository that isn't on GitHub                                                                                                                            |
| `SNAKEDEN_REPO_TOKEN`       | The token from step 2                                                                                                                                                                                                |
| `SNAKEDEN_PASSWORD`         | The password for SnakeDen, at least 12 characters. Setup makes one if it is missing.                                                                                                                                 |
| `SNAKEDEN_INSTALL_DOCKER`   | `yes` to install Docker if it is missing. `--yes` does the same.                                                                                                                                                     |
| `SNAKEDEN_TAKE_OVER`        | `yes` to move an existing Traefik and Komodo into the config repo. Default: `no`.                                                                                                                                    |
| `SNAKEDEN_INSTALL_APPS`     | `yes` to let SnakeDen [install and remove apps](#what-snakeden-may-do-in-komodo) as an administrator in Komodo, otherwise `no`. Default: `yes` for a Komodo that setup installs, `no` for one that is there already. |
| `SNAKEDEN_KOMODO_ADMIN`     | An administrator of an existing Komodo, if setup can't find one                                                                                                                                                      |
| `SNAKEDEN_KOMODO_SERVER`    | The name of this machine in an existing Komodo, if setup can't tell which one it is                                                                                                                                  |

The same names work as environment variables. `sudo` removes them unless you use `sudo -E`.

Setup remembers the answers. To change one later, run setup with a file that has only this answer. For example, with a new Cloudflare token, the file `answers` has one line:

```text
SNAKEDEN_CLOUDFLARE_TOKEN=...
```

```bash
sudo sh setup.sh --answers answers
```

To see the plan without doing it, add `--plan`. The plan needs Docker, but `--plan` never installs it. If it is missing, run `sudo sh setup.sh --only-docker` first, which installs Docker and does nothing else.

## If Traefik or Komodo are there already

Setup finds them, leaves them as they are and uses them. It asks whether their Compose files should also move into the config repo, so that setup can update them. If you agree, their containers keep running, and their names, data, keys and certificates stay. Setup first makes a backup in `/etc/snakeden/backups`.

Before you agree, read the two Compose files and make sure that no password or token is written in them. Setup refuses a file in which it finds one, but it can't recognise every secret.

If setup can't do that safely, it says what it found and changes nothing. To use Traefik and Komodo as they are, answer `no` or set `SNAKEDEN_TAKE_OVER=no`.

Setup doesn't change where such a Traefik listens. If you want only your Tailscale devices to open SnakeDen, let Traefik listen only at the Tailscale address before you run setup. Otherwise setup stops and says so.

## What SnakeDen may do in Komodo

SnakeDen uses Komodo with a user of its own, named `snakeden`. To install and remove apps, this user has to be an administrator in Komodo, because only an administrator can store passwords there.

**An administrator's key controls every machine.** Komodo can start anything with full rights on each machine that it manages. So whoever has the key of SnakeDen, or gets into SnakeDen, controls everything in Komodo and all of these machines. The key is in `/etc/snakeden/secrets/apps/snakeden.env`, which only root can open, and SnakeDen never sends it to a browser. Choose a strong password for SnakeDen.

- **Setup installs Komodo:** setup makes the user an administrator. If you set up SnakeDen before it could install apps, the next run of setup does this, and its plan says so.
- **Komodo is there already:** setup asks, and the default is `no`. Without a terminal, the user gets no more rights, unless the answers file has `SNAKEDEN_INSTALL_APPS=yes`.

Without an administrator's rights, everything else works: SnakeDen shows, starts, stops and updates apps, changes their settings, and adds machines. These things don't work:

- Installing and removing apps, also apps without a password
- Taking back an update when the data of the app has to be put back too, or when its machine doesn't have the old version anymore

To allow it later, write this line into a file named `answers`:

```text
SNAKEDEN_INSTALL_APPS=yes
```

Then run setup with it:

```bash
sudo sh setup.sh --answers answers
```

Only the first administrator of a Komodo can make others administrators. If setup uses another one, it stops and says so. Then log in to Komodo as the first administrator, open Settings, then Users, choose `snakeden` and press "Make Admin".

To take the rights back, first run setup with `SNAKEDEN_INSTALL_APPS=no` in the file. Then press "Take Admin" on the same page in Komodo, and run setup once more with `sudo sh setup.sh`. It gives the user the smaller rights if they are missing.

## Add another machine

1. In SnakeDen, open Machines and choose Add machine.
2. Give the machine a name. SnakeDen shows a command.
3. Run the command on the new machine, which needs Debian. It asks before it installs Docker.

The new machine must be able to open the addresses of SnakeDen and Komodo, here `https://den.example.com` and `https://komodo.example.com`. If they lead to a Tailscale address, set up Tailscale on the new machine first. [Machines that join by themselves](machines.md) explains what the command does.

The page of the first machine shows no disks and system updates at first. To add them, open the page, choose "Show disks and system updates", and run the command that it shows on that machine.

## Update Traefik and Komodo

Their versions are in the config repo, in `traefik/compose.yaml` and `komodo/compose.yaml` below the folder of the machine. Change them there, or accept the pull request that Renovate opens. Then run one of these commands on the machine:

```bash
sudo sh setup.sh update traefik
sudo sh setup.sh update komodo
```

Setup makes a backup, installs the new version and checks it. If the check fails, it goes back to the old version with the old data. Your apps keep running, but Komodo doesn't answer during its update, and no app opens through Traefik during the update of Traefik.

If an update is interrupted, run the same command again. It keeps a version that works, or goes back to the old one.

## Update SnakeDen

1. In the config repo, open `snakeden/compose.yaml` in the folder of the machine. Replace the tag of the image with the full id of a newer commit of SnakeDen.
2. Run setup again on the machine:

   ```bash
   sudo sh setup.sh
   ```

## Troubleshooting

- **"SnakeDen can't store passwords in Komodo, because only an admin can do that."**: SnakeDen isn't an administrator in Komodo. [What SnakeDen may do in Komodo](#what-snakeden-may-do-in-komodo) says what that means and how to change it.
- **"Another program uses port 443, which Traefik needs."**: another web server runs on the machine. Find it with `sudo ss -ltnp 'sport = :443'`, stop it, and run setup again. If Docker isn't installed yet, the message names the program.
- **"Cloudflare doesn't accept the token."**: create a new one as in [step 1](#1-create-a-cloudflare-token), and run setup again with it.
- **"The Cloudflare token doesn't see the domain example.com."**: the token is for another domain, or the permission Zone, Zone, Read is missing.
- **The address doesn't open, but setup says that it is ready**: the domain doesn't point at the machine yet. Compare the answer of `getent ahostsv4 den.example.com` with the address of the machine. A new record can take a few minutes.
- **"https://den.example.com doesn't work yet."**: the rest of the message says why. For a missing certificate, look at what Traefik says with `sudo docker logs traefik-traefik-1`, and run setup again.
- **"The processor has no AVX, which Komodo's database needs."**: in a virtual machine, set the type of the processor to `host`.
- **Setup was interrupted**: run the same command again.

## Back up

Keep a copy of these outside the machine:

- `/etc/snakeden/secrets`. Without it, the backups of Komodo can't be used on another machine.
- `helper-key.json` and `vapid.json` in `/var/lib/docker/volumes/snakeden_data/_data`. Without the first, every machine that you added has to be set up again. Without the second, every device has to turn on notifications again. `helper-key.json` exists as soon as you add a machine.
- `backup/snakeden.sqlite` in the same folder, the daily backup of SnakeDen's database.
- `/etc/snakeden/backups/komodo-daily`, the daily backups of Komodo's database.

Whoever has the secrets or `helper-key.json` can control your machines, so keep the copy in a safe place.

## Next steps

- [How setup works](setup-internals.md)
- [New versions from Git](architecture.md#new-versions-from-git) for updates of your apps
- [Every setting of SnakeDen](architecture.md#settings)
