# Set up SnakeDen

One command turns a clean Debian machine into a den: SnakeDen, Komodo and Traefik, each with HTTPS. You can run it again at any time. It continues where it stopped, and changes nothing when everything is there.

## Prerequisites

- A machine with Debian 12 or later or Ubuntu 24.04 or later, a processor of the type x86-64 with AVX, at least 2 GB of memory and 10 GB of free space. You need `sudo` on it.
- A domain at Cloudflare, for example `example.com`.
- An account on GitHub for the config repo. This private repository says what runs on your machines.
- Optional: [Tailscale](https://tailscale.com) on the machine, if only your own devices should open SnakeDen.

## 1. Create a Cloudflare token

Traefik uses it to prove to Let's Encrypt that the domain is yours.

1. In Cloudflare, open your profile, then API Tokens, and choose Create Token.
2. Use the template "Edit zone DNS". It has the permission Zone, DNS, Edit. Add the permission Zone, Zone, Read.
3. Under Zone Resources, choose your domain.
4. Create the token and keep it for step 4.

## 2. Create the config repo and its token

1. On GitHub, create a private repository without any files, for example `homelab`. If you have one already, use that. Setup only adds files to it.
2. Open Settings, Developer settings, Fine-grained tokens, and create a token for this one repository with these permissions:

   | Repository permission | Access         |
   | --------------------- | -------------- |
   | Contents              | Read and write |
   | Pull requests         | Read           |
   | Commit statuses       | Read           |
   | Actions               | Read           |

3. Keep the token for step 4.

Setup can also create the repository. The token then needs access to all repositories and the permission Administration (read and write).

## 3. Point the domain at the machine

In Cloudflare, open the DNS records of the domain and add an A record with the name `*` and the address of the machine. Turn its proxy off, so that the record says "DNS only".

- If only your own devices should open SnakeDen, use the Tailscale address of the machine. This command prints it:

  ```bash
  tailscale ip -4
  ```

- Otherwise, use the public address of the machine.

## 4. Run setup

1. Download the start script on the machine:

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/JuanDelPueblo/snakeden/main/setup.sh
   ```

2. Start it:

   ```bash
   sudo sh setup.sh
   ```

   It checks the machine and offers to install Docker if it is missing.

3. Answer the questions. What you type for a token or a password stays hidden.

4. Read the plan. Setup has changed nothing until here, except for Docker if you agreed to it. Answer `y` to go on. The end looks like this:

   ```text
   SnakeDen is ready: https://den.example.com
   ```

5. Open the address and log in. If you left the password empty, this command shows the one that setup made:

   ```bash
   sudo grep DEN_PASSWORD /etc/snakeden/secrets/apps/snakeden.env
   ```

Komodo is at `https://komodo.example.com`. Its user is `admin`, and this command shows the password:

```bash
sudo grep KOMODO_INIT_ADMIN_PASSWORD /etc/snakeden/secrets/komodo.env
```

## Run it without questions

Every answer can come from a file. Make a file named `answers` that only root can read:

```bash
sudo install -m 600 /dev/null answers
sudo nano answers
```

Fill it in:

```text
SNAKEDEN_MODE=new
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

| Answer                      | Meaning                                                                                       |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| `SNAKEDEN_MODE`             | `new` for a new setup, `join` to add this machine to one that exists                          |
| `SNAKEDEN_MACHINE`          | The name of this machine. Its folder in the config repo has the same name in lower case.      |
| `SNAKEDEN_DOMAIN`           | SnakeDen gets the name `den` below it, and Komodo the name `komodo`                           |
| `SNAKEDEN_CLOUDFLARE_TOKEN` | The token from step 1                                                                         |
| `SNAKEDEN_REPO`             | The config repo as `owner/name`, or the full address of a repository that isn't on GitHub     |
| `SNAKEDEN_REPO_TOKEN`       | The token from step 2                                                                         |
| `SNAKEDEN_LISTEN`           | `tailscale` if only devices in your Tailscale network can open the apps, otherwise `everyone` |
| `SNAKEDEN_PASSWORD`         | The password for SnakeDen, at least 12 characters. Setup makes one if it is missing.          |
| `SNAKEDEN_INSTALL_DOCKER`   | `yes` to install Docker if it is missing                                                      |
| `SNAKEDEN_TAKE_OVER`        | `yes` to move an existing Traefik and Komodo into the config repo                             |
| `SNAKEDEN_KOMODO_ADMIN`     | An administrator of an existing Komodo, if setup can't find one                               |
| `SNAKEDEN_KOMODO_SERVER`    | The name of this machine in an existing Komodo, if setup can't tell which one it is           |
| `SNAKEDEN_KOMODO_URL`       | Only with `join`: the address of the Komodo that exists                                       |
| `SNAKEDEN_ONBOARDING_KEY`   | Only with `join`: an onboarding key from that Komodo                                          |

The same names work as environment variables. `sudo` removes them unless you use `sudo -E`. To see the plan without doing it, add `--plan`.

## If Traefik or Komodo are there already

Setup finds them, leaves them as they are and uses them. It asks whether SnakeDen should also look after their updates. If you agree, their Compose files move into the config repo. Their containers keep running, and their names, data, keys and certificates stay. Setup makes a backup of Komodo first, in `/etc/snakeden/backups`.

If setup can't do that safely, it says what it found and changes nothing.

## Add another machine

1. In Komodo, open Settings, then Onboarding, and create an onboarding key.
2. On the new machine, follow step 4 and answer that it joins an existing setup.
3. Add the lines that setup prints to `machines.toml` in the folder of the first machine, and restart SnakeDen.

## Update Traefik and Komodo

Their versions are in the config repo, in `traefik/compose.yaml` and `komodo/compose.yaml` below the folder of the machine. Change them there, or accept the pull request that Renovate opens. Then run one of these commands on the machine:

```bash
sudo sh setup.sh update traefik
sudo sh setup.sh update komodo
```

Setup makes a backup, installs the new version and checks it. If the check fails, it goes back to the old version with the old data. Komodo doesn't answer while its backup is made. Your apps keep running.

## Troubleshooting

- **"Port 443 is taken"**: another web server runs on the machine. Find it with `sudo ss -ltnp 'sport = :443'`, stop it, and run setup again.
- **"Cloudflare refused the token"**: create a new one as in step 1. Check that it is for the right domain.
- **The address doesn't open, but setup says that it is ready**: the domain doesn't point at the machine yet. Compare the answer of `dig +short den.example.com` with the address of the machine. A new record can take a few minutes.
- **Setup stops while it gets a certificate**: look at what Traefik says with `sudo docker logs traefik-traefik-1`, and run setup again.
- **A processor without AVX**: MongoDB can't run on it. In a virtual machine, set the type of the processor to `host`.
- **Setup was interrupted**: run the same command again.

Keep a copy of `/etc/snakeden/secrets` outside the machine, for example in your password manager. Without it, the backups of Komodo can't be used on another machine.

## Next steps

- [How setup works](setup-internals.md)
- [New versions from Git](architecture.md#new-versions-from-git) for updates of your apps
- [Every setting of SnakeDen](architecture.md#settings)
