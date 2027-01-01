# Setting up SnakeDen

This guide takes you from a freshly installed machine to SnakeDen in your browser. It takes about half an hour, and most of that is creating accounts and tokens. You need no experience with Docker or Git.

At the end, you have:

- SnakeDen at an address such as `https://den.example.com`, which only your own devices can open
- a private repository on GitHub that says what runs on your machines
- certificates for all your apps, which renew themselves

## Before you begin

You need:

1. **A server with Debian 13, Docker and Tailscale.** [SnakeDen on Debian](debian.md#before-you-begin) says what it needs. Adding it erases nothing.
2. **An account at [Tailscale](https://tailscale.com).** It connects your devices as if they were in one network, wherever they are. The free plan is enough. Install its app on the computer and the phone with which you want to open SnakeDen.
3. **A domain that Cloudflare manages.** If you have none, buy one [at Cloudflare](https://dash.cloudflare.com/?to=/:account/domains/register). If you have one elsewhere, [add it to Cloudflare](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/). The free plan is enough. Wait until Cloudflare shows the domain as "Active". That can take a day after you have entered Cloudflare's name servers.
4. **An account at [GitHub](https://github.com).** The free plan is enough.
5. **A password manager**, or another safe place for one long key.
6. **An internet connection with IPv4** for the machine. Almost every home has one. Some rented servers have only IPv6 unless you add IPv4, and GitHub can't be reached with that.

## 1. Create the config repo

The config repo is a private repository on GitHub. SnakeDen keeps there what runs on which machine.

1. Open [the page for a new repository](https://github.com/new?name=homelab-config&visibility=private).
2. Check that "Private" is chosen. Leave everything else as it is, so that the repository is empty.
3. Press "Create repository".

Remember its name, which has two parts: `your-name/homelab-config`.

## 2. Log in to the machine

Log in with a user that has root rights, with SSH from your computer or on the machine itself:

```bash
ssh you@192.0.2.10
```

Replace `you` with the name of your user and `192.0.2.10` with the address of your machine. Then install the program and what it needs, with steps 1 and 2 of [Make it the first machine](debian.md#make-it-the-first-machine).

## 3. Start the setup

```bash
sudo snakeden setup
```

It first checks the machine:

```
Checking this machine
```

If the machine isn't in your Tailscale network yet, setup shows a link:

```
This machine isn't in your Tailscale network yet. Open this link on any device and sign in:

  https://login.tailscale.com/a/...
```

Open it, sign in, and press "Connect". Setup goes on by itself:

```
Everything is fine.
```

## 4. Answer the questions

Each question has a line that explains it. A value in brackets is a suggestion, and Enter takes it. Tokens and passwords stay invisible while you type or paste them.

Setup checks each token at once. If something is missing, it says what, and asks again.

| Question                              | Answer                                                                                                                            |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Did this machine run SnakeDen before? | Press Enter. For the other answer, see [After you have installed the machine again](#after-you-have-installed-the-machine-again). |
| The config repo                       | The name from step 1, such as `your-name/homelab-config`                                                                          |
| The token that can write              | [See below](#the-two-tokens-from-github)                                                                                          |
| The token that can only read          | [See below](#the-two-tokens-from-github)                                                                                          |
| A token for private images            | Press Enter, unless you know that you need one                                                                                    |
| A name for this machine               | For example `Home server`                                                                                                         |
| Your time zone                        | For example `Europe/Berlin`                                                                                                       |
| Your domain                           | For example `example.com`                                                                                                         |
| The Cloudflare token                  | [See below](#the-token-from-cloudflare)                                                                                           |
| The address of SnakeDen               | Press Enter to take `den.example.com`                                                                                             |
| A password for SnakeDen               | Type one with at least 12 characters, or press Enter to get one                                                                   |

### The two tokens from GitHub

A token is a password for a program. SnakeDen needs two: one that can change the config repo, and one that can only read it. Every machine gets the second one.

For each of the two, setup shows a long link. Then:

1. Open the link. The name and the permissions are filled in already.
2. Under "Repository access", choose "Only select repositories", and then your config repo.
3. Press "Generate token", and confirm it.
4. Copy the token, which starts with `github_pat_`, and paste it into the terminal.

GitHub shows a token only once. If you lose one, create another.

The tokens end after a year, and GitHub sends you a mail before that. [Replace a token](#replace-a-token) explains what to do then.

If you create the tokens without the links, give them these permissions:

| Token              | Permissions              |
| ------------------ | ------------------------ |
| That can write     | Contents: read and write |
| That can only read | Contents: read-only      |

### The token from Cloudflare

With it, SnakeDen creates the address and proves that the domain is yours. Only then does it get certificates.

1. Open [your API tokens](https://dash.cloudflare.com/profile/api-tokens). In the menus, they are under "Settings", "User settings", "API credentials", "API tokens".
2. Press "Create token", and give the token a name, such as `SnakeDen`.
3. Under "Policies", choose the template "Edit zone DNS". It allows to edit the DNS records of a zone, which is Cloudflare's word for a domain.
4. Add one more permission: to read the zone itself. In a list of permissions, it's "Zone" with "Read".
5. As the scope, choose only your domain.
6. Press "Continue to summary", and check that you see DNS with the right to edit, Zone with the right to read, and only your domain.
7. Press "Create token", copy the token, and paste it into the terminal. Cloudflare shows it only once.

Cloudflare changes this page from time to time. If it looks different, only the two permissions and the domain matter. Setup says when one of them is missing.

## 5. Save the key

Setup now makes a key and shows it on a page of its own. It opens all passwords of this machine in the config repo.

1. Copy the line that starts with `AGE-SECRET-KEY-1` into your password manager.
2. Press Enter. The key disappears from the screen.
3. Type the last 6 characters of what you have saved.

You need this key when you install the machine again. Nobody can make it a second time.

## 6. Let it work

Setup shows what it's going to do:

```
Setup will do this:
- Set the time zone to Europe/Berlin
- Keep the key for secrets on this machine
- Add .sops.yaml to your-name/homelab-config
...

Begin? [yes]:
```

Press Enter. The rest takes about five minutes, and depends on your internet connection. At the end, you see the address:

```
SnakeDen runs. Open it on a device in your Tailscale network:

  https://den.example.com
```

If setup has made the password, it's there too. Save it now, because it isn't shown again.

## 7. Open SnakeDen

Open the address on a device with Tailscale, and log in with the password. To log in with your fingerprint or face, open Settings, choose Access and select "Add passkey" under Login. You see your machine and two apps:

- **SnakeDen** is the app that you are looking at.
- **Traefik** gives every app its address and its certificate.

## What to do next

1. If setup has asked for it, turn off the key expiry of the machine: open [your machines in Tailscale](https://login.tailscale.com/admin/machines), and choose "Disable key expiry" in the menu of the machine. Otherwise it leaves your network after some months.
2. Open SnakeDen on your phone, add it to the home screen, and turn on notifications.
3. Add your other machines: choose "Add machine" on the page "Machines", and run the command from there on the other machine. Don't run `snakeden setup` on it.
4. Add an app. [The config repo](config-repo.md) explains which files it needs, and [the next section](#give-an-app-an-address) how it gets an address.

## Give an app an address

An app needs two things for an address such as `https://photos.example.com`: a file for Traefik, and a DNS record. It has a certificate already, because the one from setup covers every name in front of your domain. Only deeper names, such as `a.photos.example.com`, need a line of their own in `traefik.yaml` of the app Traefik.

1. Add a [`traefik.yaml`](config-repo.md#traefikyaml) to the folder of the app, with the address after `Host`.
2. Open your domain [at Cloudflare](https://dash.cloudflare.com), choose "DNS" and then "Records", and add a record:

   | Field        | Value                                                                                          |
   | ------------ | ---------------------------------------------------------------------------------------------- |
   | Type         | A                                                                                              |
   | Name         | The part in front of your domain, such as `photos`                                             |
   | IPv4 address | The address of the machine in Tailscale, which `tailscale ip -4` shows. It begins with `100.`. |
   | Proxy status | DNS only                                                                                       |

To skip step 2 for further apps, add one record with the name `*`. It counts for every name that has no record of its own.

### Private and public addresses

With these steps, the address is private: only devices in your Tailscale network can open it. The firewall of the machine keeps everybody else out, even if they know the address. This is right for most apps.

To let everybody open an app, without Tailscale:

1. First check which apps must stay private. The next step opens Traefik for all of them. SnakeDen itself is protected already. For each other app that must stay private, choose ["Only over Tailscale"](services.md#choose-who-can-open-an-app) in its settings. That adds the middleware to its router in `traefik.yaml`, which you can also do by hand:

   ```yaml
   middlewares:
     - tailnet-only
   ```

2. Open the ports of Traefik in its `app.toml`:

   ```toml
   ports = ["80/tcp", "443/tcp"]
   ```

3. If the machine is at home, forward the ports 80 and 443 in your router to the machine. If it's a rented server with a firewall of the provider, open them there.
4. Point the DNS record of the public app to the public address of your router or server, instead of the one in Tailscale. The records of private apps keep the one in Tailscale.

Everybody on the internet can then try to log in to the public app. Use only apps with a login of their own and a good password, and install their updates soon.

## If something goes wrong

You can stop setup at any time with `Ctrl+C`, and run `snakeden setup` again. It continues where it stopped, and doesn't change what is right already. Your answers wait in `/var/lib/snakeden/setup.env`, which only `root` can read. To answer everything anew, delete that file, and run setup again. If the files of the machine are in the config repo already, setup replaces the tokens in there, and keeps the address. Setup deletes the file at the end.

If setup cannot restore the main den, it stops before starting a new one. Correct the reported problem and run `snakeden setup --again`. Setup removes the failed choice from `/var/lib/snakeden/setup.env` so you can select a different backup. If another app with existing data failed to start, correct that problem first. Restoring over the app could replace newer data.

| Setup says                                       | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| This machine can't reach …                       | A firewall or a filter for ads can be in the way. Allow the address, and run setup again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| The clock of this machine is wrong               | Run `timedatectl set-ntp true`, and wait a minute.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| This token lacks a permission for …              | Open [your tokens](https://github.com/settings/personal-access-tokens), choose the token, add the permission that setup names, and paste the token again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| … leads to … now                                 | The address exists already. Type `yes` if nothing needs it anymore. Otherwise, press Enter and choose another address.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| … still has no certificate                       | Setup says why, with the words of Traefik. "rateLimited" means that Let's Encrypt has given out five certificates for these names within a week, for example because the machine was installed anew several times. Wait until the time that the message names. "Invalid access token" or "Authentication error" mean that Cloudflare doesn't accept the token. "i/o timeout" means that this machine can't reach the name servers 1.1.1.1 and 1.0.0.1: allow port 53 to them in your firewall. "server misbehaving" means that the name server of this machine doesn't answer. `snakeden logs traefik` shows everything that Traefik says. |
| This machine can't reach https://den.example.com | A new address can take some minutes until every name server knows it. Wait ten minutes, and run setup again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

If your browser can't open the address, although setup has finished:

- Check that Tailscale is on, on the device that you use.
- If the browser says that the address doesn't exist, your router may hide addresses that lead into a private network. Look for "DNS rebind protection" in its settings, and add your domain as an exception.

`snakeden status` shows how the machine is, and `snakeden apps` lists the apps. [The command line](command-line.md) explains more.

## After you have installed the machine again

Setup brings a machine back that is in the config repo already, for example after you have put a new disk into it. You need:

- the name of the config repo
- the token that can only read. If you don't have it anymore, create a new one [as above](#the-two-tokens-from-github)
- the key that you saved in [step 5](#5-save-the-key)

If you have a copy of the data of your apps, put it into `/var/lib/snakeden/apps` before you begin, with one folder for each app. Keep the owners and rights of all files, or some apps can't read their own data:

```bash
mkdir -p -m 700 /var/lib/snakeden/apps
cp -a /mnt/copy/photos /var/lib/snakeden/apps/
```

If the copy is on your computer, send it over SSH. This keeps the numbers of the owners, also when your computer has other users:

```bash
tar -czf photos.tar.gz --numeric-owner -C /path/to/the/copy photos # on the computer that has the data, as root
ssh root@server 'mkdir -p -m 700 /var/lib/snakeden/apps && tar -xz --numeric-owner --same-owner -C /var/lib/snakeden/apps' < photos.tar.gz
```

If the machine has [backups](backups.md), you need no copy. Setup restores what is missing from them.

```bash
snakeden setup --again
```

It then does this:

1. It finds the machine that the key belongs to.
2. If SnakeDen itself ran on this machine, it starts it again. If the machine has a new address in Tailscale, setup asks before it changes the DNS record. If one of the tokens from before has ended, it asks for a new one and saves it in the config repo.
3. If SnakeDen itself has no data anymore but there is a backup of it, setup restores that first. Your phones then still get notifications, and your other machines still know SnakeDen. If that restore fails, or setup skips it because another app has data that doesn't start, setup stops before starting SnakeDen. Fix the problem that setup names, then run `snakeden setup --again`.
4. If SnakeDen runs on another machine, setup asks for a command. Open SnakeDen, go to the machine, open "System", choose "Set up again", and paste the command.
5. It starts the other apps whose data is on the disk, with the versions from the config repo.
6. If an app has kept data before and there is none now, it offers to restore the newest backup of each such app. Data that is on the disk is never replaced.

Without backups, setup asks whether to start these apps anyway. Say no if you still want to copy the data. Later, start the app like this:

```bash
snakeden update photos
```

If the main den has no local database and no usable backup, setup stops. Typing `no` at the restore prompt also stops setup. To retry, run `snakeden setup --again` and select a working backup. A new den loses the old history. You will need to add your other machines again and set up notifications on your devices. Only if you want a new den, run this command as root.

```bash
SNAKEDEN_RESTORE=no snakeden setup --again
```

### A machine whose folder you have written yourself

`snakeden setup --again` also starts a machine for the first time, when its folder is in the config repo already. Use it when you move apps from another system, and have prepared everything on your computer:

1. [Create a machine key](config-repo.md#machine-keys), save the private key in your password manager and put the public key in `.sops.yaml`.
2. Write the files of the machine, and encrypt its secrets. [The config repo](config-repo.md) explains both. Run its checks until they find nothing.
3. Get the program onto the machine with steps 1 and 2 of [Make it the first machine](debian.md#make-it-the-first-machine), and copy the data of the apps to it, as above.
4. To create the first den from this folder, run the command below as root and enter the machine key when asked. Use it only for a new den. To recover an existing den, follow the restore steps above.

   ```bash
   SNAKEDEN_RESTORE=no snakeden setup --again
   ```

## Change the password

1. In SnakeDen, open the app SnakeDen, and choose "Change settings".
2. Under "Secrets", replace `DEN_PASSWORD`. Use at least 12 characters.
3. Save. SnakeDen starts again, and every browser and every computer has to log in anew. [Passkeys](architecture.md#passkeys) keep working.

If you have lost the password, log in with a passkey and do the same. Without one, the machine that SnakeDen runs on still has the password. Show it there as root:

```bash
grep DEN_PASSWORD /var/lib/snakeden/secrets/snakeden/.env
```

## Replace a token

To replace a token before it ends:

1. Create a new one [as above](#the-two-tokens-from-github).
2. In SnakeDen, open Settings and choose General. Select GitHub under Shared services. Press "Replace token" next to the token you want to replace. `GITHUB_TOKEN` can write, and `GITHUB_MACHINES_TOKEN` can only read. SnakeDen tests the new one, saves it and restarts. `CF_DNS_API_TOKEN` from Cloudflare is under "Secrets" in the settings of the app Traefik.
3. Delete the old one at GitHub or Cloudflare.

This also works after a token of GitHub has ended. If both have ended, SnakeDen asks for both at once. If SnakeDen can't save the new one, run `snakeden setup` on the machine that SnakeDen runs on. It notices the token that doesn't work anymore, asks for a new one, and changes nothing else.

## Without questions

Setup can also take its answers from a file, for example to set up a test machine:

```bash
snakeden setup --yes --answers answers.env
```

The file has one `NAME=value` on each line, without quotes. Setup never changes it, so delete it afterwards.

| Name                        | Meaning                                                                                                                                |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `SNAKEDEN_REPO`             | The config repo, as `owner/name`                                                                                                       |
| `SNAKEDEN_REPO_TOKEN`       | The token that can write                                                                                                               |
| `SNAKEDEN_READ_TOKEN`       | The token that can only read                                                                                                           |
| `SNAKEDEN_IMAGES_TOKEN`     | An optional classic token with only `read:packages`. Setup rejects extra permissions.                                                  |
| `SNAKEDEN_MACHINE`          | The name of the machine                                                                                                                |
| `SNAKEDEN_TIME_ZONE`        | The time zone. Without it, the one of the machine stays.                                                                               |
| `SNAKEDEN_DOMAIN`           | The domain                                                                                                                             |
| `SNAKEDEN_CLOUDFLARE_TOKEN` | The Cloudflare token                                                                                                                   |
| `SNAKEDEN_ADDRESS`          | The address of SnakeDen. Without it, `den.` and the domain.                                                                            |
| `SNAKEDEN_PASSWORD`         | The password. Without it, setup makes one, and says where it is.                                                                       |
| `SNAKEDEN_KEY`              | The private [machine key](config-repo.md#machine-keys). For recovery, use the original key.                                            |
| `SNAKEDEN_CHANGE_DNS`       | `yes` allows setup to change a DNS record that exists. Without it, setup stops.                                                        |
| `SNAKEDEN_RESTORE`          | With `--again`: the name of the target to restore missing data from, or `no`. Without it, setup takes the first one in `machine.toml`. |
| `SNAKEDEN_START_EMPTY`      | With `--again`: `yes` also starts apps whose data is missing.                                                                          |
| `SNAKEDEN_COMMAND`          | With `--again`: the command from "Set up again", for a machine whose SnakeDen runs elsewhere                                           |

With `--again`, setup needs the repo, the token that can only read, and the key. If the machine has a new address in Tailscale, it also needs `SNAKEDEN_CHANGE_DNS`. If other tokens have ended, it names what is missing.

Each of them can be in the environment instead. `SNAKEDEN_IMAGE` can only be there: it names another image for SnakeDen itself.
