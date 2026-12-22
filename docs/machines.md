# Machines that join by themselves

A Debian machine joins SnakeDen with one pasted command. After that, a small program on it, the helper, reports the state of the machine to the den and does a few things that need rights on the machine, such as installing system updates. This page explains the protocol between the two, what an attacker could do, and why it was built this way.

Nothing here is active until somebody adds a machine. Machines in `machines.toml` stay as they are. A Debian machine from that file can get a helper too.

## The pieces

| Piece                      | What it does                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `src/helper`               | The program that runs on a machine, as root, under systemd. `protocol.ts` is shared with the den.    |
| `src/helper/install.sh`    | What the pasted command runs. It installs Docker after asking, and the helper.                       |
| `src/drivers/helper`       | The den's side: the connection, the keys, and one driver for each machine that has a helper          |
| `src/core/machine-list.ts` | `MachineList`, the one list of machines. It has those from the file and those that joined.           |
| `src/core/machine-care.ts` | What the den can do with a machine, without knowing how. The sample system has a version of its own. |
| `src/features/machines`    | The API and the screens                                                                              |

## Joining

1. The person gives the machine a name. The den makes a one-time key of 32 random bytes, stores its SHA-256 hash with the name and an end 30 minutes later, and shows the command. The key itself is only in the reply. The command also has the den's public key.
2. The command downloads `install.sh` from the den and runs it with the key. The script asks before it installs Docker, installs `smartmontools`, downloads the helper for the processor, and runs `snakeden-helper join`.
3. The helper makes an Ed25519 key pair in `/var/lib/snakeden` and opens a WebSocket to the den. It sends the one-time key, its public key, and a signature that proves that it has the private half.
4. The den compares the hash, marks the key as used, stores the public key, and answers with a signature of its own. The helper checks it with the public key from the command, and never accepts another den from then on.
5. The den creates the server in Komodo. The helper has also made a key pair for Periphery and sent only the public half, so the den registers that one and answers with the public key of Komodo's Core. No secret of Komodo travels. The helper starts Periphery in a container, which connects out to Core and listens on no port.
6. systemd starts the helper, now and after every start of the machine.

If the answer in step 4 gets lost, the same command works again on the same machine: a used key still counts for the public key that used it, until its 30 minutes are over. It never works for another one.

A machine without Docker, or with a Periphery that somebody else set up, joins without step 5. The den shows everything about it except apps. After Docker was installed, "Set up apps" on its page gives another command.

### What Komodo needs for this

It works the same in Komodo 2.3 and 2.4. The den's user in Komodo needs one more right: open Settings, then Users, then `snakeden`, and turn on "Create Server Permission". Komodo must not have `KOMODO_DISABLE_NON_ADMIN_CREATE` set. The machine must reach Komodo's Core at the address in Komodo's own setting `KOMODO_HOST`. If something of this is missing, the page says so before the command is run, and the machine can still join. It then has everything except apps.

Komodo gives whoever creates a server every right on it, including a shell. So the den's key for Komodo controls each machine that joined.

## The connection

The helper connects to `wss://<den>/helper/connect`. Nothing connects to the machine. Every message is JSON.

| Order | From   | Message   | Content                                                                                      |
| ----- | ------ | --------- | -------------------------------------------------------------------------------------------- |
| 1     | Den    | `hello`   | A random number of the den (32 bytes)                                                        |
| 2     | Helper | `join`    | The one-time key, the public key, a random number of the helper, a signature                 |
| 2     | Helper | `connect` | The id of the machine, a random number of the helper, the number of its process, a signature |
| 3     | Den    | `welcome` | The id of the machine, the den's public key, its address, a signature                        |
| 3     | Den    | `refused` | A sentence that says why. The connection ends.                                               |

The signatures cover a transcript: a fixed label with the version of the protocol, the kind of message, both random numbers, and the public keys of both sides. A signature of one connection is therefore worth nothing in another one, on another den, or as another kind of message.

After that, both sides send sealed messages: `[number, text, signature]`. The signature covers the hash of the transcript, the direction, the number and the text. The number starts at 1 and grows by one. Whoever receives anything else closes the connection.

TLS already protects the way to the den, but it often ends at a reverse proxy, or at a company that offers a tunnel. Because the messages are signed end to end, neither can add an order here. They can still read the reports.

A signature alone doesn't say when a request was sent. So the helper sends something at least every 20 seconds, and each request names the last message that the den had received. The helper refuses a request when it sent the next one more than a minute ago. Nobody can hold a restart back and deliver it at night.

### Requests

The den can ask for exactly these things, and `parseRequest` in `protocol.ts` checks every field:

| Request            | Arguments                              | What the helper does                                                                                |
| ------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `report`           | Whether to look for updates            | Reads everything again and reports it                                                               |
| `install-updates`  | The id of the list that the person saw | Looks for updates again, refuses if the list is another one, and installs them                      |
| `restart`          | The boot id that the person saw        | Restarts the machine, unless it has already restarted since then                                    |
| `test-disk`        | The id of a disk, `short` or `long`    | Starts the self-test of a disk that it has reported itself                                          |
| `go-back`          | The id of the version before           | Only on a machine with a system image: starts the version before next time                          |
| `update-helper`    | A signed description of the program    | Replaces itself, see below                                                                          |
| `update-periphery` | None                                   | Brings Periphery to the version of Komodo, see [below](#keeping-periphery-at-the-version-of-komodo) |
| `leave`            | None                                   | Stops Periphery and the helper, and deletes the keys                                                |

There is no request that carries a command, a script, a path or an address to download from, and none may be added. A new one gets its own entry in `Request`, its own check, and its own function in `src/helper/requests.ts`. The request that updates Traefik and Komodo belongs there as well.

A request that takes longer is a job. The helper writes each job to the disk before it starts, runs it in a systemd unit of its own, and tells the den about every step. So an update that restarts the helper, the network or the den goes on, and the den hears the result when the helper is back. Only one job runs at a time. The den never sends a request twice.

## What an attacker could do

| Attack                                                 | What happens                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record a connection and send it again                  | Both random numbers are new in every connection, so no old signature fits. Inside a connection, the number of each message must be the next one.                                                                                                                                                                                                                                                                                |
| Hold a request back                                    | The helper refuses it after a minute.                                                                                                                                                                                                                                                                                                                                                                                           |
| Read a pasted command later                            | The key has worked once or its 30 minutes are over.                                                                                                                                                                                                                                                                                                                                                                             |
| Use a pasted command first                             | The attacker's own machine joins, and the owner's command fails and says that the key was used. The owner removes the machine that isn't theirs.                                                                                                                                                                                                                                                                                |
| Guess a one-time key                                   | It has 256 random bits.                                                                                                                                                                                                                                                                                                                                                                                                         |
| Steal the den's database                               | It holds public keys and hashes. Neither opens a connection. The den's private key is in a file of its own, `helper-key.json`.                                                                                                                                                                                                                                                                                                  |
| Steal the whole data folder                            | The thief can prove to be the den, but every helper connects only to the den's address. If the thief also controls the address or the proxy in front of it, the machines obey the thief. Every machine then has to join again.                                                                                                                                                                                                  |
| Control the reverse proxy, or the tunnel that ends TLS | On this connection, the proxy can read the reports and cut the line, but not give orders. The web app passes through the same proxy, though. It could read the password there and use the den like its owner. While a machine joins, it could also change the script that the command downloads. Use only a proxy that you trust like the den itself.                                                                           |
| Take over the den                                      | The attacker can send every request from the list, on every machine, and can offer another address. The program of the helper needs a signature that the den can't make. With the den's key for Komodo, the attacker can do whatever that key allows, on every machine with Periphery.                                                                                                                                          |
| Take over one machine                                  | Its helper can only speak for itself: the den takes the id of the machine from its key and never from a report. The den checks the size and shape of every report, removes characters that steer a terminal, and limits how many messages it takes from one machine, also over several connections. A machine can have 20 alerts at a time and 40 new or worse ones in an hour. After that, one alert says that there are more. |
| Copy a machine with its disk                           | See below.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Open many connections                                  | An unknown connection has ten seconds for its first message. One address can have four waiting at the same time, and all together 256. A new one takes the place of the oldest.                                                                                                                                                                                                                                                 |
| Restore an old backup of the den                       | Machines that were removed after the backup are back in the list, and their keys work again. So do the old keys of machines that were set up again after it. Remove those machines once more, or set them up again.                                                                                                                                                                                                             |

### A machine that was copied

A copy of a disk or a VM has the same key. Each process of the helper makes a random number when it starts, and names it in every connection. If the den hears from a process, then from another one, and then from the first again, two machines are running. The den then refuses every request that changes something, and reports a problem until only one of them has been heard for ten minutes. On the copy, run the command from "Add machine" with a new name. A new one-time key always makes a new key pair.

A copy that runs only while the original is off can't be told from it.

### A clock that is wrong

The handshake uses random numbers and never the time. Only the den's own clock decides when a one-time key ends. If that clock is set back by more than five minutes, the keys from before don't work anymore. The helper sends its own time with every report, and the den moves all dates in the report by the difference. A certificate can't be checked with a clock that is wrong by months. The command then says that the clock is the cause.

### A den that moves to another address

The helper trusts the den's key and not its address. While the old address still works, the den tells its new one in `welcome`. From then on, the helper tries that one first. It also keeps the address that somebody last gave it on the machine itself, so a wrong one can't cut it off. If the old address is already gone, run this on each machine:

```bash
sudo snakeden-helper address https://new.example.com
```

### A lost key of the den

Include `helper-key.json` in the backups. If it's missing or damaged while machines need it, the den still starts, but no machine can connect or join. Copy the file back from a backup, and they connect again without a restart of the den.

If there is no backup, write the word `new` into the file and restart the den:

```bash
echo new > /data/helper-key.json
```

The den then makes a new pair and forgets the keys of all machines. They stay in the list, and each has to be set up again on its page. The den never does this by itself, because a file that is only missing for a moment, for example because a folder isn't mounted, would otherwise cost every machine.

## Updating the helper

The image of the den holds the helper for both kinds of processors. A new den can so offer a new helper, but it must not be able to install any program that it likes. So the description of a program (version, processor, SHA-256) is signed with an Ed25519 key that is not in the den. The public half is in `src/helper/release-key.ts` and becomes part of the helper. The helper refuses a description without a valid signature, for another processor, or with a version that isn't newer than its own.

The new program replaces the old one with a rename, and the old one stays next to it. If the new one can't connect to the den within five minutes after its first start, it puts the old one back.

Without a release key, the den offers no update. This command on the machine then replaces the program. It trusts the address of the den, like the command that joined the machine:

```bash
curl -fsSL https://den.example.com/helper/install.sh | sudo sh -s -- https://den.example.com --update
```

[Making the release key](#making-the-release-key) explains how to turn it on.

### Making the release key

1. Run `bun scripts/build-helper.ts new-key`. It prints a private key and writes the public one to `src/helper/release-key.ts`.
2. Put the private key into the GitHub secret `HELPER_RELEASE_KEY`, and into a safe place of your own.
3. Commit `release-key.ts`. Helpers that were built before don't know the key, so run the command with `--update` on their machines once.

Raise `helperVersion` in `src/helper/protocol.ts` with every change to the helper. Otherwise no machine gets it.

## Keeping Periphery at the version of Komodo

Nobody has to update Periphery on the machines after an update of Komodo's Core. The den does that by itself, one machine after the other.

This isn't urgent. Komodo 2.3.4 and 2.4.0 work together in both directions: a machine connects, starts and stops apps, and connects again after a restart. But a later version may not, and Periphery would otherwise stay old for good.

1. Every report names the version of the Periphery that the helper has started. One that somebody else set up isn't in the report, so the den leaves it alone.
2. Every five minutes, the den compares that with the version of Core. It goes on only if both are plain version numbers, Periphery is the older one, and nothing else changes on that machine. A running change of an app there, an automation or a change of the config also makes it wait. While it updates Periphery, none of these can start in SnakeDen. That takes a minute or two, and half an hour at most.
3. The den sends the request `update-periphery`. It has no arguments.
4. The helper asks Core for its version at `/version`, at the address that Periphery has used since the machine joined. It stops if the answer isn't a plain version number or isn't newer.
5. It downloads the image, copies Periphery's key, stops the old container and starts the new one with the same settings. That takes a few seconds. The apps are containers of their own and go on.
6. If the new one hasn't logged in to Core after three minutes, the helper stops it, looks at its log once more, restores the key and starts the old container again. An update that was cut off, for example by a power failure, is repaired by the helper within moments.

The old one can come back only as long as the new one hasn't logged in. Periphery 2.4 adds a second key at its first start, and Core refuses a login without it from then on. So the first login is the moment at which the helper throws the old one away.

A success is in the history of the machine and is no news. After a failure, one alert says "Couldn't update Komodo on" with the name of the machine. The den tries again after an hour, then after two, and at last once a day. The other machines wait until the next look, because they would likely have the same trouble. Komodo's own alert about different versions is left out for these machines.

SnakeDen can't see what others do in Komodo itself. If someone deploys an app there in the few seconds of the update, that deploy can fail and has to be repeated.

### Why the request has no version

A den in wrong hands could otherwise choose which version runs as root on every machine. Now it can only ask a machine to do what it should do anyway. The name of the image is in the helper, the address of Core comes from the time when the machine joined, and an older version is never installed. Whoever controls Core can choose among the released versions of Periphery, but Core can already do everything on a machine that Periphery can.

## Restarting a machine

The question names the apps that will stop. The den notes them and the boot id, and asks the helper to restart. It then waits for a report with another boot id, and until every one of these apps runs again. If an app doesn't come back within ten minutes, the change fails and names it.

The den can run on the machine that restarts. It finds that out by comparing the boot id with its own, because a container has that of its machine. The note is in the database, so the den that starts afterwards checks the apps and shows that as a change of its own.

## Two ways to update the system

`src/helper/system.ts` describes what the rest of the helper needs: which updates wait, install them, whether a restart is needed, and go back. There are two versions of it:

- `debian.ts` uses `apt-get`. It can't go back.
- `bootc.ts` uses `bootc` for machines whose whole system is one image. An update prepares the next image, which runs after a restart, and the image before stays available.

The helper chooses by asking the machine and not by a setting.

## Removing a machine

The den refuses to remove a machine while apps run on it. Otherwise it asks the helper to leave and waits until it has confirmed that, takes the server out of Komodo, and forgets the key. Docker and the data of apps stay on the machine. An offline machine can be removed too. Its helper is refused from then on, and `sudo snakeden-helper leave` cleans it up. A server in Komodo that the den didn't make stays there, and the den says so.

A machine in wrong hands could keep an app running or make up a change that never ends, so that it can't be removed this way. `POST /api/machines/expel` therefore checks nothing and waits for nothing: it first forgets the key and closes the connection, ends every change on the machine, and only then takes it out of Komodo and the list. If Komodo fails, the machine stays in the list without a key, and it can be tried again.

A machine whose helper hasn't answered for a while can be set up again. Its old key works until the new command has been used.

## Rejected alternatives

- **Sending the version of Komodo with the request.** The den would then choose what runs on the machine, although the machine can ask Core itself.
- **Letting the helper follow Core without the den.** All machines would update at the same time, also in the middle of a change, and a version that doesn't work would reach all of them at once.
- **Onboarding keys of Komodo.** Only an administrator of Komodo can make them. They are secrets that can be used many times, and a Periphery that still has one brings its server back after it was removed.
- **SSH from the den.** It needs an open port and a key in the den that can do everything.
- **Commands through Komodo.** Komodo can run a shell on a machine with Periphery, so the den could do everything here without a program of its own. But the key in the den would then need the right to run any command on every machine.
- **Client certificates.** The reverse proxy would have to pass them on, and every proxy does that differently.
- **Polling over HTTPS.** Every request would need its own signature against replay, and a restart would wait for the next question.
- **Signing only the handshake.** Whoever ends the TLS connection could then add orders after it.
- **Letting the den vouch for new helpers.** A den in wrong hands could then run any program as root on every machine, and the closed list of requests would be worth nothing.
