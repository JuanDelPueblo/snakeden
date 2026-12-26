# A den at home

If your den runs on a server on the internet, you can't use it while that server or your line is down. A home den is a second den on a machine at home. It shows and changes your machines there, also without the internet.

You need these things:

- The main den is an app in your config repo, and has [access to GitHub](architecture.md#new-versions-of-apps).
- The main den has a name of its own, such as `den.example.com`, with nothing else below it. [What both share](#what-both-share) says why.
- Another machine that is always on and runs [Traefik as setup makes it](setup.md), also in [the network `den`](config-repo.md#the-network-den).

## Add it

1. In the main den, open Settings and select "General".
2. Under "Dens", select "Add home den".
3. Choose an online machine at home to open its System tab.
4. Under "Home den", select "Add home den" and confirm.
5. [Add its name](#its-name) to your DNS.

SnakeDen does the rest: it writes the app `home-den` into the config repo, encrypts its key for that machine, installs it, and tells the machines about it. If something fails or the home den never answers, select "Add home den" again.

All machines listen to the home den, except the one with the main den. To change that, use the switches on the card.

Open the main den once on every phone and computer after that. The app then knows the address of the home den.

## Its name

The home den is at `home.` and the name of the main den, such as `home.den.example.com`. The name needs one address at home and another one elsewhere. Your machines use the name too, to reach the home den.

1. **For elsewhere.** Open your domain [at Cloudflare](https://dash.cloudflare.com), choose "DNS" and then "Records", and add a record:

   | Field        | Value                                                              |
   | ------------ | ------------------------------------------------------------------ |
   | Type         | A                                                                  |
   | Name         | `home.den`                                                         |
   | IPv4 address | The Tailscale address of the machine, from `tailscale ip -4` there |
   | Proxy status | DNS only                                                           |
   | TTL          | 1 min                                                              |

2. **For home.** In your Pi-hole or router, add a local DNS record for `home.den.example.com` with the address that the machine has at home. Without this step, the home den works only on devices with Tailscale, and only while the internet works.

The card warns while the name has no address on the internet. It can't see the record at home. To check that one, run `nslookup home.den.example.com` on a computer at home.

Traefik gets a certificate for the name by itself. That needs the internet once, and again every few weeks. The app lets in only devices at home and in your Tailscale network.

## When the main den is away

You can update an installed app to a version the machine has already seen in Git. The machine still needs access to any images or source code it has to download. Wait for the main den to return before you install a new app or change the version in Git.

- **In the app.** After four seconds without an answer, the app offers "Open home den". It opens the same page there. Once the main den answers again, the home den offers "Open main den".
- **On the command line.** [The program](command-line.md#from-another-computer) asks the home den by itself, and says so.
- **As a notification.** After about four minutes, the home den tells your devices that the machine with the main den is down, and once more when it's back. If your line at home is down instead, the main den tells you "Home is offline".

If both dens work and only the way between them is broken, each reports the other one. The two messages share one place on your device, so you see only the last one.

## What each den does

|                                                                                | Main den | Home den                                        |
| ------------------------------------------------------------------------------ | -------- | ----------------------------------------------- |
| Shows and changes machines                                                     | All      | Those that you chose                            |
| Starts, stops, updates and restores apps                                       | Yes      | Yes, with what the machine has last seen in Git |
| Updates apps by itself                                                         | Yes      | No                                              |
| Installs apps, and changes settings, secrets, machines, keys and notifications | Yes      | No                                              |
| Sends notifications                                                            | All      | Only that the main den is down                  |

Both can ask at the same time. The machine makes one change after the other, and both dens show what the other one does. What a den has missed, it adds to its history later. The schedules of apps and backups go on without any den, because the machines run them.

The home den gets each version from the main den, once that has worked with it for five minutes. Don't update it yourself.

## What both share

The main den sends these to the home den at each change:

- What it takes to check a login. The password itself isn't in it.
- The keys for the command line, as hashes.
- The names and public keys of the [passkeys](architecture.md#passkeys). You add, rename and remove them in the main den.
- The keys and the list of devices for notifications.
- The machine names and public keys, your name and the name of the config repo.
- The [Home layout](interface.md#the-tiles-on-home) saved in the main den. The home den displays the last layout it received, including during an outage. Links added through Edit Home appear on both dens. Apps appear only when available on the home den.

If the home den was off, it gets them when it's back. A new password or session key is the exception: it closes the home den, because you may have changed it to lock somebody out. SnakeDen tells you, and "Add home den" on the page of its machine opens it again. Each den tracks read and dismissed messages separately. Clearing the Inbox in one den leaves the other den's messages unchanged.

With a home den, the login cookie is good for the name of the main den and for all names below it. The browser would send it to any site there. So don't give another app a name such as `photos.den.example.com`. SnakeDen doesn't add a home den while it knows of such an app, and gives no app such a name while there is a home den.

## Security

- **The machine at home.** Whoever controls the home den can change the machines that listen to it. With the keys for the login, they can also get into the main den. Choose a machine that you trust as much as the one with the main den.
- **If it was stolen or somebody broke in.** Remove the home den, or remove its machine from SnakeDen, which removes the home den too. Then change `DEN_PASSWORD` and `DEN_SESSION_KEY` of the main den, which ends all logins, all keys for the command line and the key of the home den. Do both, because the thief may know what checks a login. Choose a password that you haven't used before.

  The keys for notifications change by themselves when a home den loses its trust. Every device gets one last message about it and subscribes again, at the latest when somebody opens the app there.

  Whoever has the disk of a machine can also have what it got from you. That goes for every machine, also one without a home den. Replace these:

  - The token for the domain at Cloudflare, `CF_DNS_API_TOKEN` in the folder of Traefik. If other machines use the same one, change it there too.
  - `GITHUB_MACHINES_TOKEN` of the main den. It can read the whole config repo.
  - The sign-ins for backups, such as the one for Google Drive, and the ones for registries in `secrets.env` of the machine.
  - The passwords and keys in the `secrets.env` of the apps that ran there.

  Then take the key of the machine out of `.sops.yaml`. The passwords of its backups stay in the hands of the thief, so also end the access to the place where they are.

- **The key in Git.** `HOME_DEN_KEY` is encrypted for that one machine, and the main den doesn't keep it. Adding the home den again makes a new key, and the old one is worth nothing from then on.
- **An old backup of the main den.** It knows a home den again that you have removed since then. If you have changed the password or the session key in between, nobody trusts it. Otherwise remove it once more.
- **What the machines refuse.** From a home den, a machine accepts no other den, no other access to the config repo, no update of SnakeDen's program and no request to leave.

## Remove it

In the main den, open Settings and select "General". Under "Dens", select "Manage home den". On the System tab, select "Remove home den" and confirm. The machines stop listening to it first. Then its app goes away, and its folder in Git. Machines that are offline stop listening as soon as they reach the main den.

If the machine is offline, its app stays there. The home den closes as soon as it hears from the main den that it was removed. Remove the app on its page when the machine is back.

Its own page in Apps can't remove it, because the machines would go on listening to it.

Delete the two DNS records yourself.

If the main den moves to another address, remove the home den and add it again.

## How it works

The code is in `src/features/home-den`. The machine's side is in [Machines](machines.md#two-dens).

1. The main den makes a key pair. The machines get the public half. The main den keeps only the hash of a token that follows from the private half.
2. The home den opens `GET /api/home-den/shared` at the main den with that token, and keeps what it gets in `shared.json`. It says every 20 seconds that it's there. The main den never connects to the home den.
3. The home den says that the main den is down only if something else on the internet answers and the main den doesn't, twice in a row. Otherwise the line at home is the cause.
4. The main den notes the login under which it was added. Under another one, it trusts the home den no more, and neither do the machines.

### Rejected alternatives

- **The app asks both dens.** Browsers don't let a page ask a private address in the background without further permissions. A link always works.
- **Two equal dens.** Both would update apps by themselves, and somebody would have to decide which one is right after a break. With one den that acts by itself, nothing has to be decided.
- **A copy of the database.** It would bring keys and settings that the home den doesn't need.
- **An entry in DNS made by the den.** It would need a token that can change your whole domain.
