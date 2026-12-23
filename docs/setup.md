# Setting up SnakeDen

This guide takes you from a freshly installed machine to SnakeDen in your browser. It takes about half an hour, and most of that is creating accounts and tokens. You need no experience with Docker or Git.

At the end, you have:

- SnakeDen at an address such as `https://den.example.com`, which only your own devices can open
- a private repository on GitHub that says what runs on your machines
- certificates for all your apps, which renew themselves

## Before you begin

You need:

1. **A machine with SnakeDen's system.** [System image](system-image.md#installing) explains how to install it. The installation deletes everything on the system disk.
2. **An account at [Tailscale](https://tailscale.com).** It connects your devices as if they were in one network, wherever they are. The free plan is enough. Install its app on the computer and the phone with which you want to open SnakeDen.
3. **A domain that Cloudflare manages.** If you have none, buy one [at Cloudflare](https://dash.cloudflare.com/?to=/:account/domains/register). If you have one elsewhere, [add it to Cloudflare](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/). The free plan is enough.
4. **An account at [GitHub](https://github.com).** The free plan is enough.
5. **A password manager**, or another safe place for one long key.

## 1. Create the config repo

The config repo is a private repository on GitHub. SnakeDen keeps there what runs on which machine.

1. Open [the page for a new repository](https://github.com/new?name=homelab-config&visibility=private).
2. Check that "Private" is chosen. Leave everything else as it is, so that the repository is empty.
3. Press "Create repository".

Remember its name, which has two parts: `your-name/homelab-config`.

## 2. Log in to the machine

Log in as `root`, with SSH from your computer or on the machine itself:

```bash
ssh root@192.0.2.10
```

Replace `192.0.2.10` with the address of your machine.

## 3. Start the setup

```bash
snakeden setup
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

| Token              | Permissions                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| That can write     | Contents, Pull requests and Workflows: read and write. Actions and Commit statuses: read-only. |
| That can only read | Contents: read-only                                                                            |

### The token from Cloudflare

With it, SnakeDen creates the address and proves that the domain is yours. Only then does it get certificates.

1. Open [your API tokens](https://dash.cloudflare.com/profile/api-tokens), and press "Create Token".
2. Next to "Edit zone DNS", press "Use template".
3. Under "Permissions", press "Add more", and choose "Zone", "Zone" and "Read".
4. Under "Zone Resources", choose your domain.
5. Press "Continue to summary", and then "Create Token".
6. Copy the token, and paste it into the terminal.

## 5. Save the key

Setup now makes a key and shows it on a page of its own. It opens all passwords of this machine in the config repo.

1. Copy the line that starts with `AGE-SECRET-KEY-1` into your password manager.
2. Press Enter. The key disappears from the screen.
3. Type the last 6 characters of what you have saved.

You need this key when you install the machine again. Nobody can make it a second time.

## 6. Let it work

Setup shows what it's going to do:

```
This is what happens now:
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

Open the address on a device with Tailscale, and log in with the password. You see your machine and two apps:

- **SnakeDen** is the app that you are looking at.
- **Traefik** gives every app its address and its certificate.

## What to do next

1. If setup has asked for it, turn off the key expiry of the machine: open [your machines in Tailscale](https://login.tailscale.com/admin/machines), and choose "Disable key expiry" in the menu of the machine. Otherwise it leaves your network after some months.
2. Install [Renovate](https://github.com/apps/renovate) for the config repo. It looks for new versions of your apps, and SnakeDen then shows them.
3. Open SnakeDen on your phone, add it to the home screen, and turn on notifications.
4. Add your other machines: choose "Add machine" on the page "Machines", and run the command from there on the other machine. Don't run `snakeden setup` on it.
5. Add an app. [The config repo](config-repo.md) explains which files it needs.

## If something goes wrong

You can stop setup at any time with `Ctrl+C`, and run `snakeden setup` again. It continues where it stopped, and doesn't change what is right already. Your answers wait in `/var/lib/snakeden/setup.env`, which only `root` can read. To answer everything anew, delete that file. Setup deletes it at the end.

| Setup says                                       | What to do                                                                                                                                                                        |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| This machine can't reach …                       | A firewall or a filter for ads can be in the way. Allow the address, and run setup again.                                                                                         |
| The clock of this machine is wrong               | Run `timedatectl set-ntp true`, and wait a minute.                                                                                                                                |
| This token lacks a permission for …              | Open [your tokens](https://github.com/settings/personal-access-tokens), choose the token, add the permission that setup names, and paste the token again.                         |
| … leads to … now                                 | The address exists already. Type `yes` if nothing needs it anymore. Otherwise, press Enter and choose another address.                                                            |
| There is still no certificate for …              | Look at `snakeden logs traefik`. Most of the time, the Cloudflare token is for another domain. Let's Encrypt also gives out only a few certificates for the same names each week. |
| This machine can't reach https://den.example.com | A new address can take some minutes until every name server knows it. Wait ten minutes, and run setup again.                                                                      |

If your browser can't open the address, although setup has finished:

- Check that Tailscale is on, on the device that you use.
- If the browser says that the address doesn't exist, your router may hide addresses that lead into a private network. Look for "DNS rebind protection" in its settings, and add your domain as an exception.

`snakeden status` shows how the machine is, and `snakeden apps` lists the apps. [The command line](command-line.md) explains more.

## After you have installed the machine again

Setup brings a machine back that is in the config repo already, for example after you have put a new disk into it. You need:

- the name of the config repo
- the token that can only read. If you don't have it anymore, create a new one [as above](#the-two-tokens-from-github)
- the key that you saved in [step 5](#5-save-the-key)

The data of your apps has to be in `/var/lib/snakeden/apps` before you begin. If you have a copy, put it there. Setup can't restore backups yet.

```bash
snakeden setup --again
```

It then does this:

1. It finds the machine that the key belongs to.
2. If SnakeDen itself ran on this machine, it starts it again. If the machine has a new address in Tailscale, setup asks before it changes the DNS record.
3. If SnakeDen runs on another machine, setup asks for a command. Open SnakeDen, go to the machine, choose "Set up again", and paste the command.
4. It starts the other apps with the versions from the config repo.

If an app has kept data before and there is none now, setup asks whether to start it anyway. Say no if you still want to copy the data. Later, start the app like this:

```bash
snakeden update photos
```

If the data of SnakeDen itself is gone, it starts with an empty history. Your other machines then don't know it anymore. Add each of them again.

## Replace a token

To replace a token before it ends:

1. Create a new one [as above](#the-two-tokens-from-github).
2. In SnakeDen, open the app that uses it, and change it under "Secrets": the app SnakeDen has `GITHUB_TOKEN`, which can write, and `GITHUB_MACHINES_TOKEN`, which can only read. Traefik has `CF_DNS_API_TOKEN` from Cloudflare.
3. Delete the old one at GitHub or Cloudflare.

If a token of GitHub has ended already, SnakeDen can't save a new one. Run `snakeden setup` on the machine that SnakeDen runs on. It notices the token that doesn't work anymore, asks for a new one, and changes nothing else.

## Without questions

Setup can also take its answers from a file, for example to set up a test machine:

```bash
snakeden setup --yes --answers answers.env
```

The file has one `NAME=value` on each line, without quotes. Setup never changes it, so delete it afterwards.

| Name                        | Meaning                                                                                      |
| --------------------------- | -------------------------------------------------------------------------------------------- |
| `SNAKEDEN_REPO`             | The config repo, as `owner/name`                                                             |
| `SNAKEDEN_REPO_TOKEN`       | The token that can write                                                                     |
| `SNAKEDEN_READ_TOKEN`       | The token that can only read                                                                 |
| `SNAKEDEN_IMAGES_TOKEN`     | A classic token with `read:packages`. Optional.                                              |
| `SNAKEDEN_MACHINE`          | The name of the machine                                                                      |
| `SNAKEDEN_TIME_ZONE`        | The time zone. Without it, the one of the machine stays.                                     |
| `SNAKEDEN_DOMAIN`           | The domain                                                                                   |
| `SNAKEDEN_CLOUDFLARE_TOKEN` | The Cloudflare token                                                                         |
| `SNAKEDEN_ADDRESS`          | The address of SnakeDen. Without it, `den.` and the domain.                                  |
| `SNAKEDEN_PASSWORD`         | The password. Without it, setup makes one, and says where it is.                             |
| `SNAKEDEN_KEY`              | The key for secrets. Make one with `age-keygen`, and save it before you begin.               |
| `SNAKEDEN_CHANGE_DNS`       | `yes` allows setup to change a DNS record that exists. Without it, setup stops.              |
| `SNAKEDEN_START_EMPTY`      | With `--again`: `yes` also starts apps whose data is missing.                                |
| `SNAKEDEN_COMMAND`          | With `--again`: the command from "Set up again", for a machine whose SnakeDen runs elsewhere |

With `--again`, only the repo, the token that can only read, and the key are needed.

Each of them can be in the environment instead. `SNAKEDEN_IMAGE` can only be there: it names another image for SnakeDen itself.
