# Machines

Every server in SnakeDen runs [SnakeDen's system](system-image.md) and joins the den with one pasted command. After that, a program on it, the agent, reports the state of the machine to the den and does what needs rights on the machine, such as installing a system update. This page explains the protocol between the two, what an attacker could do, and why it was built this way.

## The pieces

| Piece                      | What it does                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `src/agent`                | The program that runs on a machine, as root, under systemd. `protocol.ts` is shared with the den.    |
| `src/agent/install.sh`     | What the pasted command runs. It installs the agent.                                                 |
| `src/drivers/agent`        | The den's side: the connection, the keys, and one driver for each machine                            |
| `src/core/machine-list.ts` | `MachineList`, the one list of machines                                                              |
| `src/core/machine-care.ts` | What the den can do with a machine, without knowing how. The sample system has a version of its own. |
| `src/features/machines`    | The API and the screens                                                                              |

## Joining

1. A person gives the machine a name. The den makes a one-time key of 32 random bytes, stores its SHA-256 hash with the name and an end 30 minutes later, and shows the command. The key itself is only in the reply. The command also has the den's public key.
2. The command downloads `install.sh` from the den and runs it with the key. The script stops with one sentence if the machine runs another system. Otherwise it downloads the agent for the processor to `/var/lib/snakeden/bin/snakeden` and runs `snakeden join`.
3. The agent makes an Ed25519 key pair in `/var/lib/snakeden` and opens a WebSocket to the den. It sends the one-time key, its public key, and a signature that proves that it has the private half.
4. The den compares the hash, marks the key as used, stores the public key, and answers with a signature of its own. The agent checks it with the public key from the command, and never accepts another den from then on.
5. systemd starts the agent as `snakeden-agent.service`, now and after every start of the machine. The unit is part of the system image and does nothing until the program is there.

If the answer in step 4 gets lost, the same command works again on the same machine: a used key still counts for the public key that used it, until its 30 minutes are over. It never works for another one.

### How the agent knows the system

Joining works only where both of these exist:

- `/run/ostree-booted`, which Linux has while a system image runs
- `/usr/share/snakeden/release`, which only the image of SnakeDen has

### The command on a machine

`snakeden` is the same program. `snakeden agent` is what systemd starts. Everything else is for a person with root rights:

| Command                         | What it does                                     |
| ------------------------------- | ------------------------------------------------ |
| `snakeden join <address> <key>` | Joins a den, with the key from "Add machine"     |
| `snakeden status`               | Shows whether the machine is connected           |
| `snakeden address <address>`    | Uses another address of the same den             |
| `snakeden leave`                | Leaves the den, and deletes the program and keys |
| `snakeden version`              | Shows the version of the program                 |

## The connection

The agent connects to `wss://<den>/agent/connect`. Nothing connects to the machine. Every message is JSON.

| Order | From  | Message   | Content                                                                                     |
| ----- | ----- | --------- | ------------------------------------------------------------------------------------------- |
| 1     | Den   | `hello`   | A random number of the den (32 bytes)                                                       |
| 2     | Agent | `join`    | The one-time key, the public key, a random number of the agent, a signature                 |
| 2     | Agent | `connect` | The id of the machine, a random number of the agent, the number of its process, a signature |
| 3     | Den   | `welcome` | The id of the machine, the den's public key, its address, a signature                       |
| 3     | Den   | `refused` | A sentence that says why. The connection ends.                                              |

The signatures cover a transcript: a fixed label with the version of the protocol, the kind of message, both random numbers, and the public keys of both sides. A signature of one connection is therefore worth nothing in another one, on another den, or as another kind of message.

After that, both sides send sealed messages: `[number, text, signature]`. The signature covers the hash of the transcript, the direction, the number and the text. The number starts at 1 and grows by one. Whoever receives anything else closes the connection.

TLS already protects the way to the den, but it often ends at a reverse proxy, or at a company that offers a tunnel. Because the messages are signed end to end, neither can add an order here. They can still read the reports.

A signature alone doesn't say when a request was sent. So the agent sends something at least every 20 seconds, and each request names the last message that the den had received. The agent refuses a request when it sent the next one more than a minute ago. Nobody can hold a restart back and deliver it at night.

### Requests

The den can ask for exactly these things, and `parseRequest` in `protocol.ts` checks every field:

| Request          | Arguments                                 | What the agent does                                                                                  |
| ---------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `report`         | Whether to look for updates               | Reads everything again and reports it                                                                |
| `install-update` | The id of the version that the person saw | Looks for updates again, refuses if the version is another one, and gets it ready for the next start |
| `restart`        | The boot id that the person saw           | Restarts the machine, unless it has already restarted since then                                     |
| `test-disk`      | The id of a disk, `short` or `long`       | Starts the self-test of a disk that it has reported itself                                           |
| `go-back`        | The id of the version before              | Starts the version before next time                                                                  |
| `update-agent`   | A signed description of the program       | Replaces itself, see below                                                                           |
| `leave`          | None                                      | Stops the agent, and deletes the program and the keys                                                |

There is no request that carries a command, a script, a path or an address to download from, and none may be added. A new one gets its own entry in `Request`, its own check, and its own function in `src/agent/requests.ts`.

A request that takes longer is a job. The agent writes each job to the disk before it starts, runs it in a systemd unit of its own, and tells the den about every step. So an update that restarts the agent, the network or the den goes on, and the den hears the result when the agent is back. Only one job runs at a time. The den never sends a request twice.

## What an attacker could do

| Attack                                                 | What happens                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Record a connection and send it again                  | Both random numbers are new in every connection, so no old signature fits. Inside a connection, the number of each message must be the next one.                                                                                                                                                                                                                                                                               |
| Hold a request back                                    | The agent refuses it after a minute.                                                                                                                                                                                                                                                                                                                                                                                           |
| Read a pasted command later                            | The key has worked once or its 30 minutes are over.                                                                                                                                                                                                                                                                                                                                                                            |
| Use a pasted command first                             | The attacker's own machine joins, and the owner's command fails and says that the key was used. The owner removes the machine that isn't theirs.                                                                                                                                                                                                                                                                               |
| Guess a one-time key                                   | It has 256 random bits.                                                                                                                                                                                                                                                                                                                                                                                                        |
| Steal the den's database                               | It holds public keys and hashes. Neither opens a connection. The den's private key is in a file of its own, `den-key.json`.                                                                                                                                                                                                                                                                                                    |
| Steal the whole data folder                            | The thief can prove to be the den, but every agent connects only to the den's address. If the thief also controls the address or the proxy in front of it, the machines obey the thief. Every machine then has to join again.                                                                                                                                                                                                  |
| Control the reverse proxy, or the tunnel that ends TLS | On this connection, the proxy can read the reports and cut the line, but not give orders. The web app passes through the same proxy, though. It could read the password there and use the den like its owner. While a machine joins, it could also change the script that the command downloads. Use only a proxy that you trust like the den itself.                                                                          |
| Take over the den                                      | The attacker can send every request from the list, on every machine, and can offer another address. A new program for the agent needs a signature that the den can't make.                                                                                                                                                                                                                                                     |
| Take over one machine                                  | Its agent can only speak for itself: the den takes the id of the machine from its key and never from a report. The den checks the size and shape of every report, removes characters that steer a terminal, and limits how many messages it takes from one machine, also over several connections. A machine can have 20 alerts at a time and 40 new or worse ones in an hour. After that, one alert says that there are more. |
| Copy a machine with its disk                           | See below.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Open many connections                                  | An unknown connection has ten seconds for its first message. One address can have four waiting at the same time, and all together 256. A new one takes the place of the oldest.                                                                                                                                                                                                                                                |
| Restore an old backup of the den                       | Machines that were removed after the backup are back in the list, and their keys work again. So do the old keys of machines that were set up again after it. Remove those machines once more, or set them up again.                                                                                                                                                                                                            |

### A machine that was copied

A copy of a disk or a VM has the same key. Each process of the agent makes a random number when it starts, and names it in every connection. If the den hears from a process, then from another one, and then from the first again, two machines are running. The den then refuses every request that changes something, and reports a problem until only one of them has been heard for ten minutes. On the copy, run the command from "Add machine" with a new name. A new one-time key always makes a new key pair.

A copy that runs only while the original is off can't be told from it.

### A clock that is wrong

The handshake uses random numbers and never the time. Only the den's own clock decides when a one-time key ends. If that clock is set back by more than five minutes, the keys from before don't work anymore. The agent sends its own time with every report, and the den moves all dates in the report by the difference. A certificate can't be checked with a clock that is wrong by months. The command then says that the clock is the cause.

### A den that moves to another address

The agent trusts the den's key and not its address. While the old address still works, the den tells its new one in `welcome`. From then on, the agent tries that one first. It also keeps the address that somebody last gave it on the machine itself, so a wrong one can't cut it off. If the old address is already gone, run this on each machine:

```bash
sudo snakeden address https://new.example.com
```

### A lost key of the den

Include `den-key.json` in the backups. If it's missing or damaged while machines need it, the den still starts, but no machine can connect or join. Copy the file back from a backup, and they connect again without a restart of the den.

If there is no backup, write the word `new` into the file and restart the den:

```bash
echo new > /data/den-key.json
```

The den then makes a new pair and forgets the keys of all machines. They stay in the list, and each has to be set up again on its page. The den never does this by itself, because a file that is only missing for a moment, for example because a folder isn't mounted, would otherwise cost every machine.

## Updating the agent

The image of the den holds the agent for both kinds of processors. A new den can so offer a new agent, but it must not be able to install any program that it likes. So the description of a program (version, processor, SHA-256) is signed with an Ed25519 key that is not in the den. The public half is in `src/agent/release-key.ts` and becomes part of the agent. The agent refuses a description without a valid signature, for another processor, or with a version that isn't newer than its own.

The new program replaces the old one with a rename, and the old one stays next to it. If the new one can't connect to the den within five minutes after its first start, it puts the old one back.

Without a release key, the den offers no update. This command on the machine then replaces the program. It trusts the address of the den, like the command that joined the machine:

```bash
curl -fsSL https://den.example.com/agent/install.sh | sudo sh -s -- https://den.example.com --update
```

[Making the release key](#making-the-release-key) explains how to turn it on.

### Making the release key

1. Run `bun scripts/build-agent.ts new-key`. It prints a private key and writes the public one to `src/agent/release-key.ts`.
2. Put the private key into the GitHub secret `AGENT_RELEASE_KEY`, and into a safe place of your own.
3. Commit `release-key.ts`. Agents that were built before don't know the key, so run the command with `--update` on their machines once.

Raise `agentVersion` in `src/agent/protocol.ts` with every change to the agent. Otherwise no machine gets it.

## Restarting a machine

The question names the apps that will stop. The den notes them and the boot id, and asks the agent to restart. It then waits for a report with another boot id, and until every one of these apps runs again. If an app doesn't come back within ten minutes, the change fails and names it.

The den can run on the machine that restarts. It finds that out by comparing the boot id with its own, because a container has that of its machine. The note is in the database, so the den that starts afterwards checks the apps and shows that as a change of its own.

## Updating the system

The whole system is one image, and `src/agent/bootc.ts` updates it with [bootc](https://bootc.dev). An update downloads the next version while the machine runs. It starts with the next restart, and the version before stays on the machine, so that a person can go back to it. The agent never restarts the machine by itself.

## Removing a machine

The den refuses to remove a machine while apps run on it. Otherwise it asks the agent to leave, waits until it has confirmed that, and forgets the key. The data of apps stays on the machine. An offline machine can be removed too. Its agent is refused from then on, and `sudo snakeden leave` cleans it up.

A machine in wrong hands could keep an app running or make up a change that never ends, so that it can't be removed this way. `POST /api/machines/expel` therefore checks nothing and waits for nothing: it forgets the key, closes the connection, ends every change on the machine and takes it out of the list, all at once.

A machine whose agent hasn't answered for a while can be set up again. Its old key works until the new command has been used.

## Rejected alternatives

- **SSH from the den.** It needs an open port and a key in the den that can do everything.
- **Client certificates.** The reverse proxy would have to pass them on, and every proxy does that differently.
- **Polling over HTTPS.** Every request would need its own signature against replay, and a restart would wait for the next question.
- **Signing only the handshake.** Whoever ends the TLS connection could then add orders after it.
- **Letting the den vouch for new agents.** A den in wrong hands could then run any program as root on every machine, and the closed list of requests would be worth nothing.
