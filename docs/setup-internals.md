# How setup works

Setup installs SnakeDen, Komodo and Traefik on a clean Debian machine. This page explains how it works and why. [Set up SnakeDen](setup.md) is the guide for people who run it.

## The two halves

`setup.sh` runs on the machine itself. It needs only `curl` and what every Debian has. It checks the machine, offers to install Docker, and starts the second half.

The second half is the library in `src/setup` with a thin command around it. It runs in a container that is removed when it ends. The container comes from the image `ghcr.io/juandelpueblo/snakeden:COMMIT_ID-setup`, which is the image of the den plus Docker's command line, Compose and Git. It uses the network of the machine, so it sees the machine's ports and addresses. It gets Docker's socket and the folder `/etc/snakeden` at the same path as on the machine, because Compose resolves paths on its own side and Docker opens them on the machine's side.

## Check, plan, apply

1. **Check** looks at the machine, at Docker, at Cloudflare and at the config repo. It changes nothing. Something that would make setup fail later stops it here, with every problem listed at once.
2. **Plan** asks each step what it would change. A step answers with sentences, or with nothing when it is done. Setup shows the sentences and asks before it goes on.
3. **Apply** goes through the steps in order. It asks each step again right before it runs, and once more after that. A step that still wants to change something then has failed.

A step has no memory of its own. It looks at what is there, so a run that was interrupted continues, and a second run finds nothing to do.

## What is on the machine

| Place                                     | What it holds                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `/etc/snakeden/answers.env`               | The answers, so that the next run doesn't ask again                                                    |
| `/etc/snakeden/version`                   | The version of setup, so that the next run uses the same one                                           |
| `/etc/snakeden/secrets/`                  | The secrets that setup made or was given. Only root can open the folder.                               |
| `/etc/snakeden/secrets/apps/snakeden.env` | The secrets of the den. Only this file is mounted into its container.                                  |
| `/etc/snakeden/repo/`                     | A copy of the config repo                                                                              |
| `/etc/snakeden/applied/`                  | The Compose files that Traefik and Komodo were last started with, and the state of an update that runs |
| `/etc/snakeden/backups/<part>/<time>/`    | Backups from before a takeover or an update. Setup keeps the last five from updates.                   |
| `/etc/snakeden/backups/komodo-daily/`     | The backups that Komodo makes of its database                                                          |
| `/etc/sysctl.d/90-snakeden.conf`          | Only with Tailscale: lets Traefik start before Tailscale has its address                               |
| `/etc/komodo/`                            | The folder in which Periphery works                                                                    |

Only root can open the folders `secrets` and `backups`. Every run checks this, because a folder that someone puts back from a copy often has other rights.

Secrets never go into the config repo. The Compose files name their secret files by their full path.

The den gets its file as a mount, and `DEN_SECRETS` names the path inside the container. Komodo shows the environment of a container to everyone who may see the app there, but not the content of a mounted file. Periphery doesn't mount the secrets.

## Networks

The Traefik that setup installs is in two Docker networks:

- `proxy` is for the apps. Traefik looks for them there.
- `snakeden` is for the den and Komodo's Core. An app that could reach the den directly could make up the address of its visitors, and guess the password without waiting.

MongoDB and Periphery are only in the network of the Compose project `komodo`.

## The config repo

There is one folder per machine, and one folder per app inside it:

```text
README.md
renovate.json
cloud-server/traefik/compose.yaml
cloud-server/komodo/compose.yaml
cloud-server/snakeden/compose.yaml
cloud-server/snakeden/machines.toml
```

Setup adds a file only when it is missing. A file that is already there wins, also when it differs from what setup would write. The versions of Traefik and Komodo are the ones in these files.

Setup starts Traefik and Komodo itself, with Compose and the files in `/etc/snakeden/repo`. The den is an app in Komodo like any other, so Komodo deploys it from the config repo. Setup deploys it again when its files in the config repo or its secrets have changed.

## Komodo without a person

Komodo's image contains its command line tool `km`. It writes to the database directly, so `docker exec CORE km create api-key --for admin snakeden-setup` gives an API key without a login. This works the same in Komodo 2.3.4 and 2.4.0. Whoever may use Docker on the machine is root there, so this opens nothing new.

With that key, setup creates the user `snakeden` with the rights from [First start](architecture.md#first-start), including the one to add machines, and a key for it, registers the token of the config repo, and creates the repo `config` and the stack `snakeden`. If Komodo already has another repo named `config`, the new one is named `snakeden-config`. The first server comes from Komodo's own setting `KOMODO_FIRST_SERVER_NAME`. Core and Periphery trust each other through the public keys in a volume that both use.

The administrator's key also makes the user `snakeden` an administrator, with the request `UpdateUserAdmin`. Both versions accept it for a service user, but only from a super admin. That is the first user of a Komodo, and in a new one it is the `admin` that setup made. The request comes last, because Komodo refuses to change the other rights of an administrator. The user gets those rights all the same, so that it still works if someone takes the administrator's rights away. Setup itself never takes them away.

Setup does this without a question only in a Komodo that it installed itself. It recognises that by the Compose file, which names `secrets/komodo.env`. A Komodo that moved into the config repo has a file of its own, so it still counts as someone else's.

## Certificates

Traefik gets one certificate for the domain and every name below it, through a DNS record that it writes with the Cloudflare token. No port has to be open to the internet for that, and the public list of certificates doesn't show the names of the apps.

## What exists already

Setup recognises Traefik and Komodo by their images. By default it uses what it finds and leaves it alone. The den then gets the entry point, the certificate resolver and the network of the Traefik that is there.

With `SNAKEDEN_TAKE_OVER=yes`, the part moves into the config repo, so that [an update](#updates-of-traefik-and-komodo) can look after it. A takeover never starts a container again:

1. Setup reads the Compose files that the running containers name in their labels.
2. It writes the same content for the config repo, with the project name in it, and with full paths instead of relative ones.
3. It lets Compose resolve the old and the new files and compares the results. It also compares them with the running containers. Volumes, networks, images and settings must be equal.
4. It makes a backup. For Komodo, this is the database, with `km database backup`, and the folder with the keys. For Traefik, it is the certificates. The old Compose file is in it too.
5. It commits the file.

Setup changes nothing and says what it found when a container wasn't made by Compose, when there are several Compose files, when a file is missing or can't be resolved, when the results differ, when Traefik and Komodo are in the same Compose project, or when a file has a secret written in it.

## Updates of Traefik and Komodo

`updatePart("traefik" | "komodo", options)` in `src/setup/update.ts` brings a part to the versions in the config repo:

1. It gets the newest config repo and compares the images there with the running ones. It refuses an older Komodo and another major version of the database, because neither can read the data. It also refuses when it couldn't go back: when Komodo's database is in another Compose project, when Komodo's key is only inside its container, or when a running container of something else writes to the same data.
2. It downloads the new images while the old ones still run.
3. It stops the part and copies its volumes, its Compose file and its secrets into a backup.
4. It starts the part with the new file and checks it. Komodo must answer with the new version, accept the key of the den and reach its server. Traefik must answer on its ports. Only what worked before the update has to work after it.
5. If the check fails, it stops the part, puts the volumes back and starts the old file.

Before it stops anything, setup writes down what it is doing in `applied/<part>.update.json`. After an interruption, the next `update` of this part or the next normal run reads that file. It keeps the old or the new version if one of them runs and passes the check. Otherwise it goes back to the old one. The new version may have run for days by then, so setup first keeps its data in the folder `new-data` of the backup. The file also says whether the old data is back already. From then on, setup never puts it back a second time, because the old version may have written something new.

A normal run of setup never changes a version. It starts a part again when other settings in its file have changed, but with the images that it has. When the tag of such an image means a newer one by now, setup names the old one by its digest.

Copying the volumes of a stopped database takes a moment in which Komodo is away, but the way back is exact for every database and every version. Komodo 2.4 rewrites its database and its key files at the first start, and Komodo 2.3 can read neither afterwards.

## Other machines

Setup is only for the machine with the den. The others join with "Add machine", which [Machines that join by themselves](machines.md) explains. Setup prepares Komodo for that: the user `snakeden` may create servers, and `KOMODO_HOST` is the address that other machines use, `https://komodo.example.com`. A Komodo that was there before keeps its own `KOMODO_HOST`. If other machines can't use that address, the page with the command says so.

## Known limits

- **Traefik holds Docker's socket.** It needs it to find the apps, and mounting the socket read-only doesn't limit what Docker does. Whoever breaks into Traefik is root on the machine. A second container that passes on only harmless requests would prevent that. It isn't built yet.
- **An existing Traefik that stays shares one network with every app.** The den joins that network, so an app there can reach the den without Traefik and guess the password without waiting. The Traefik that setup installs doesn't have this problem, unless an existing Komodo is only in networks that it shares with apps.
- **Networks don't separate the den from the machine itself.** An app with `network_mode: host` and every user who can log in to the machine can reach the den without Traefik, and guess the password without waiting.
- **The user `snakeden` in Komodo is an administrator, or can become one.** With installs it is one, and [the guide](setup.md#what-snakeden-may-do-in-komodo) says what that means. Without them, its right Inspect shows the environment of every container on the machine. In it are the secrets of Komodo itself, with the first password of its administrator, and the Cloudflare token of Traefik. The same goes for everyone else who has this right for the server. Mounted files would prevent that, as they do for the den. They aren't used here yet.
- **`SNAKEDEN_LISTEN=tailscale` isn't a firewall.** Traefik listens only on the Tailscale address. A machine in the same local network segment can still send packets for that address to this machine, and Docker passes them on. Add a firewall rule if you don't trust the machines in that segment.
- **Going back resets every folder that a part can write to.** That includes folders of the machine that other programs use. Only `/var/log` and the folders of the system are left out. Other services in the Compose project of Traefik or Komodo stop and go back with it.
- **A list of names decides what looks like a secret.** A takeover refuses a Compose file with a value behind a name such as `PASSWORD`, `TOKEN` or `API_KEY`. It can't recognise a secret with a harmless name, so read the file before you agree.

## Rejected alternatives

- **Installing everything from the start script.** Shell can't be tested well, and TrueNAS and the helper need the same steps.
- **Letting Komodo start itself and Traefik as stacks.** A failed update would take away the tool that could undo it.
- **Logging in to Komodo with the first password.** It works only when setup made the password, so a takeover would need a person.
- **Restoring Komodo with `km database restore`.** It doesn't empty the database first, and it has no answer to a changed database version.
- **Remembering finished steps in a file.** The file would be wrong as soon as someone changes something by hand.
- **Docker's command line in the image of the den.** It would double the size of every update, and the den has no use for it.
