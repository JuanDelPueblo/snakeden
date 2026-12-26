# A login and DNS for your apps

Two apps do something for all others. Authelia asks for a login before anybody gets to an app. Pi-hole answers for names at home, so that `films.example.com` leads to your own machine without a detour, and blocks ads on the way. SnakeDen connects both with your apps by itself.

You can do without either. SnakeDen always has its own login.

## Prerequisites

- An app with an address, as in [Installing apps](installing.md)
- Traefik on the same machine as the app
- For Pi-hole: a machine at home that always has the same address, best as [`[network]`](config-repo.md#machinetoml) in its `machine.toml`

## Choose who can open an app

1. Open the page of the app, and choose "Change settings".
2. Under "Access", choose one:

   | Choice              | Who gets to the app                                                                                                                                     |
   | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Everyone            | Everyone who can reach the machine. On a rented server, or if your router forwards to it, that is the whole internet. Only the app's own login is left. |
   | After a login       | Whoever has logged in to Authelia                                                                                                                       |
   | Only over Tailscale | Devices in your Tailscale network                                                                                                                       |

3. Choose "Save changes". If strangers could get in from then on, SnakeDen asks once more.

The form for a new app has the same choice. It starts with "After a login" if Authelia is there, unless something of the app would stop working. Otherwise you have to choose, unless Traefik lets in only Tailscale anyway.

Saving changes `traefik.yaml` of the app with one commit, and nothing else in that file. SnakeDen reads the choice from there too, so a change on GitHub shows up here.

**"Set by hand"** means that the file does something that these choices don't fit, for example another password or two addresses with different rules. SnakeDen then leaves it alone. Change the file under "Other files".

### Apps on a phone

An app on a phone or a TV can't fill in the login page of Authelia. That is why Jellyfin, Immich and some others start with "Everyone": they have a login of their own. The form says so when you choose otherwise.

To keep the login for browsers and let such an app through, open only its API. Add a second router to `traefik.yaml`:

```yaml
http:
  routers:
    photos:
      rule: Host(`photos.example.com`)
      middlewares: [authelia]
      service: photos
    photos-api:
      rule: Host(`photos.example.com`) && PathPrefix(`/api`)
      service: photos
```

The app must ask for a login or a key itself at everything below `/api`. The choice then says "Set by hand".

### Ports next to the address

The choice is about the address. If the machine also opens a port for the app, whoever uses that port gets past it. The page warns you. Remove the port from `compose.yaml` and `app.toml` if nothing needs it.

### Only over Tailscale

The address has to lead to the Tailscale address of the machine, which begins with `100.`. [Setting up SnakeDen](setup.md#give-an-app-an-address) shows how to make that record.

After `snakeden setup`, Traefik lets in only Tailscale, whatever you choose for a single app. [Private and public addresses](setup.md#private-and-public-addresses) explains how to open it.

## Install Authelia

1. Install Authelia from the catalog, on the machine whose apps need a login. Give it an address with the same domain as those apps, such as `auth.example.com`.
2. Choose your user name and password. Git gets a hash of the password, encrypted.
3. Choose "After a login" for each app that should ask.

One login counts for all apps below the domain. Authelia asks again after 12 hours, or when you have used none of them for two hours. With "Remember me", it lasts for a month. Authelia works only for apps on its own machine and with its own domain. The domain has to be yours: with an address such as `films.duckdns.org`, use `authelia.films.duckdns.org`.

After several wrong passwords, Authelia ignores the address that they came from for some minutes. Your other devices still get in.

### Add a second factor

1. Open the settings of Authelia in SnakeDen, and change `one_factor` to `two_factor` in `configuration.yml`. Before that, Authelia doesn't let you add one.
2. Open the address of Authelia, and log in. It asks you to add a device, for example an app for one-time passwords.
3. Authelia asks for a code first. Open the page of Authelia in SnakeDen, choose its logs, and then the service `codes`. The code is there.

Do all three at once. Until you have added your first device, everybody who has your password and can read this log can add one of their own. That includes keys for the command line that may only look. Once you have one, nobody can add or remove a device without it.

### Add a person or change a password

1. Make a hash on any computer with Docker:

   ```bash
   docker run --rm -it authelia/authelia:4.39.28 authelia crypto hash generate argon2
   ```

2. Open the settings of Authelia in SnakeDen. For a new password, replace the secret `PASSWORD` with the hash.
3. For another person, add a secret such as `SAM_PASSWORD` with the hash, and add the person below `users:` in `compose.yaml`:

   ```yaml
   "sam":
     displayname: "Sam"
     email: "sam@example.com"
     password: "${SAM_PASSWORD}"
   ```

### Before you remove Authelia

Choose something else for every app that asks for a login. The question before the removal names them. Traefik doesn't open an address whose login is missing, so those apps would be out of reach.

## Install Pi-hole

1. Install Pi-hole from the catalog, on a machine at home. The form asks for the address of that machine, because Pi-hole answers only there. It takes only an address of a network at home, because an open DNS server on the internet would be used to attack others.
2. In your router, set that address as the DNS server for your home.
3. Open the page of the machine, and its tab "System". "DNS at home" shows whether Pi-hole answers, and how many addresses of your apps it knows.

Every address of an app is in Pi-hole a moment after the app is there, and goes when the app goes. This also works for apps on your other machines, if they're in the same network and have an address in `machine.toml`. What you add in Pi-hole yourself stays as it is.

These get no name at home:

- Addresses that are only for Tailscale, and all apps of a machine whose Traefik lets in only Tailscale. The address at home would lead to a closed door.
- Apps on machines elsewhere, such as a rented server
- Apps that aren't in your config repo

### Pause blocking

If a website doesn't work, choose "Pause blocking for 5 minutes" on the page of the machine, under "System", and load the website again. Blocking starts again by itself. "Block again" ends the pause.

### Which DNS server the machine itself uses

Never the Pi-hole on it. Otherwise the machine couldn't download a new Pi-hole when the old one is broken. Write another one into `dns` in `machine.toml`, such as your router. The checks refuse the address of the machine there, and the page of the machine warns you if it got that address some other way.

If your router asks Pi-hole for everything itself, use a server on the internet, such as `9.9.9.9`.

## Use another app for it

SnakeDen knows an app by what its `app.toml` says, and not by its name:

```toml
provides = "login"
middleware = "authelia"
```

`middleware` is the name of a middleware in the `traefik.yaml` of the same app, which sends visitors without a login away. Any app that Traefik can ask with `forwardAuth` works. The first address in that file says for which domain it is.

`provides = "dns"` is only for Pi-hole 6, because SnakeDen writes files that others don't read. It needs these mounts and this setting, which the template has:

```yaml
environment:
  FTLCONF_misc_etc_dnsmasq_d: "true"
volumes:
  - ${APP_DATA}/data:/etc/pihole
  - ${APP_DATA}/dnsmasq:/etc/dnsmasq.d
```

Each machine can have one app for each of the two.

## Troubleshooting

**"Pi-hole doesn't answer"**

Devices at home that use it can't open websites now. Open the page of Pi-hole and look at its log, or restart it. If it doesn't help, set your router to another DNS server until it works again.

**"Pi-hole doesn't know some addresses"**

It reads new names within some seconds. If the note stays, restart Pi-hole.

**An address leads elsewhere at home, although Pi-hole knows it**

The device asks another DNS server. Look for a second one in your router, and for "Private DNS" or "Secure DNS" on the device. Some routers also hide addresses that lead into your own network. Look for "DNS rebind protection" there, and add your domain as an exception.

**The login page comes back after each login**

The app has another domain than Authelia, or the clock of the machine is wrong.

**An app shows a login page and then doesn't load**

It loads something in the background that the login keeps out. Reload the page once. If that doesn't help, choose something else for this app.

## Why it is built this way

- **Traefik's file says it, and nothing else.** A list of its own in the den could say something else than what Traefik does. For a question of who gets in, that must not happen.
- **"Set by hand" instead of a guess.** SnakeDen names an access only when every address of the app has exactly that one. Something that it doesn't know could be a lock or a hole.
- **A login that is missing keeps everybody out.** Traefik doesn't open an address whose middleware it can't find or reach.
- **Names in a file of their own.** Pi-hole reads `hosts/snakeden.list` in its folder by itself. The names are there after a restart too, need no password, and can't mix with yours. Its API would have to change the one list that also has your entries.
- **A second file for each name.** Without it, Pi-hole asks others for the IPv6 address of a name that it knows only with IPv4. If the name is also in the public DNS, some devices would then leave your home to get back in. Names below an app's, such as `www.example.com` for an app on `example.com`, still come from outside.
- **The machine with Pi-hole reads the config repo itself.** So names work while the den is away, and no other machine or person can send some.
- **Pi-hole's own password for commands.** The agent pauses blocking through the API of Pi-hole. It uses the password that Pi-hole makes at each start and leaves in its folder, so you can change yours at any time.
