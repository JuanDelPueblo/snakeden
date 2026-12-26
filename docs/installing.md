# Installing apps

SnakeDen installs an app from its catalog, or from a Compose file that you paste. It writes the files of the app into your [config repo](config-repo.md), and the machine installs them from there. If the app doesn't work, SnakeDen takes everything back.

## Prerequisites

- A private [configuration repository on GitHub](setup.md#1-create-the-config-repo) with a token that has read and write access to Contents. Connect the repository to the main den before installing apps. If you see **Connect GitHub before installing apps**, open the setup instructions in a separate tab so you can return to your selection.
- A machine that has [joined](machines.md) and is online. The repository needs a folder for it with a `machine.toml`, which may be empty.
- The key of the machine in Git, if the app has a password. The page of the machine shows "Save key in Git" while it's missing. That also adds the folder with `machine.toml`.
- Traefik on the machine, if people open the app with a browser. An address leads nowhere without it.
- A name in your DNS that leads to the machine, such as `films.example.com`. At home, [Pi-hole](services.md#install-pi-hole) can do that by itself. Otherwise you create it.

## Install an app from the catalog

1. Open Apps and choose "Install app".
2. Choose an app.
3. Choose the machine, if you have several.
4. Check the name and the address. Both start with something that is still free.
5. Choose [who can open it](services.md#choose-who-can-open-an-app).
6. Answer the questions of the app:
   - For a folder with your own files, write its full path on a pool, such as `/mnt/tank/films`. If you leave it empty, the files go to the data of the app.
   - For a password, type one or choose "Generate password". Save it in your password manager now, because nobody can read it here later.
7. Turn on "Automatic updates" if new versions shouldn't wait for you.
8. Choose "Review install". Check the app name and destination in the summary. Open "Files in Git" to review each file.
9. Choose "Install".

You see each step. At the end, the page says that the app is installed, and often what to do first. "Open app" leads to it. You can leave the page meanwhile, because the install goes on without it.

## Install an app from a Compose file

Use this for an app that isn't in the catalog. Its makers often have a Compose file on their website.

1. Open Apps, choose "Install app", and then "Another app" at the end of the list.
2. Paste the Compose file.
3. If the app has a file named `.env`, fill it in and paste its content too.
4. Choose "Read file". SnakeDen looks up the images now, so this can take some seconds.
5. Check the name, what people open, and who can open it. A number that is already there comes from the file or from the image.
6. Fill in what the file leaves open.
7. Choose "Review install". "Changes to your file" lists what SnakeDen has changed, with a reason for each change.
8. Choose "Install".

### What SnakeDen changes in the file

| In the file                                                   | What becomes of it                                                                                                                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Volumes that Docker manages, and folders such as `./data`     | A folder in the data of the app, which snapshots and backups include                                                                                    |
| A folder that only the image names                            | A folder in the data of the app too                                                                                                                     |
| A part of a volume, with `subpath`                            | A folder of its own in the data of the app                                                                                                              |
| A folder of another computer, such as `/home/sam/films`       | A question. A folder on a pool of the machine stays.                                                                                                    |
| A single file, such as `./app.conf`                           | A question for its content. The file is then in Git, and the app can only read it. If the name doesn't say whether it's a file or a folder, you choose. |
| `latest`, `17` and other versions that move on                | The version of today with its digest, from the registry. When the image doesn't say its version, the tag that leads to the same image, such as `35.0.4` |
| The port that people open                                     | An address. The machine opens the other ports.                                                                                                          |
| Labels for Traefik                                            | `traefik.yaml` with the same address. Other settings in the labels are named, but left out.                                                             |
| Passwords in the file or in `.env`, also inside of an address | Encrypted in `secrets.env`, with their names in the file                                                                                                |
| A variable without a value                                    | A question. The answer can stay empty, unless the file says with `:?` that it can't.                                                                    |
| A password that only stands for one, such as `changeme`       | A question                                                                                                                                              |
| Other values from `.env`                                      | Written into the file. Names without a value are left out.                                                                                              |
| `/etc/localtime` and `TZ`                                     | The time zone of the machine                                                                                                                            |
| Networks that have to exist already                           | Left out                                                                                                                                                |
| A service without `restart`                                   | `restart: unless-stopped`, unless another service waits for its end                                                                                     |

SnakeDen finds passwords by the names of settings and by their place in an address, and then everywhere else in the file. Before it writes to Git, it looks through all files once more and refuses to go on if one of the passwords is still there. It can't recognize a password that stands only in a command or in a comment, so the review warns you when something looks like one. Look at the files once yourself before you install.

`.env` is read as Docker Compose reads it, with quotes, comments and variables in values. If a line can't be read, the page names it.

A file can't be installed when it needs one of these. The page then says what to change:

- An image that has to be built first
- Settings from other files, with `extends` or `include`, or with `secrets` or `configs` from a file
- A folder with files that come with the project, such as `./provisioning` that the app only reads. Put the folder on a pool of the machine, and write that path into the file.
- A single file that the app writes to, such as `./app.db`, or a private key
- A folder and another one inside of it, such as `./data` and `./data/web`

## Remove an app

1. Open the page of the app, and choose "Remove app".
2. Choose what stays:
   - "Keep its data" moves the data to `/var/lib/snakeden/removed` on the machine. Without it, the data is deleted for good.
   - "Keep it in Git" leaves the files in Git, so you can install the app again with the same settings.
3. Choose "Remove app".

If `docker_socket` or `system_access` in `machine.toml` names the app, remove it there too.

## What happens during an install

1. The den reads the config repo and checks the new app with [all of its rules](config-repo.md#checks), also next to the other apps of the machine: no name, address or port may be there twice.
2. The machine encrypts the passwords with its own key. The den sends them over the signed connection, and saves them nowhere.
3. The den adds all files with one commit to `main`, named "Install" and the app. It writes only into the new folder of the app.
4. The machine gets the commit, downloads the images, starts the app and waits until it works. [How the agent runs apps](apps.md) has the details.

From then on, SnakeDen looks for new versions of it, and shows them at the app.

If step 4 fails, the machine takes the app away again, and the den removes the folder with another commit. The message says what went wrong, and that nothing is left. Choose "Change answers" to try again.

If the den restarts in the middle, the next one goes on: it looks at what Git and the machine have, and finishes the install or takes it back.

When the machine doesn't answer after a failure, the den leaves the app in Git, because it could be running. Open the page of the app later, and start or remove it there.

Installs take turns when they write to Git. Each one looks at the repository once more before that, so two at once can't get the same name or address.

## Troubleshooting

**"Git has no folder for this machine yet"**

Open the page of the machine and choose "Save key in Git". If its key is in Git already, add an empty file `machine.toml` in a folder with the name of the machine to the repository. The message has the exact path.

**"Git doesn't have the key of this machine yet"**

Open the page of the machine and choose "Save key in Git".

**"Whoever controls Docker controls the machine"**

The app wants to control Docker. If you trust it with that, add its name to `docker_socket` in `machine.toml` on GitHub, and install it then. The same goes for `system_access`.

**"The registry doesn't have an image, or it's private"**

SnakeDen can't ask private registries for a version. Write an exact version into the Compose file, and list the registry in [`machine.toml`](config-repo.md#machinetoml), so that the machine can sign in.

**"SnakeDen asks only registries on the internet"**

A pasted file is text from outside, so SnakeDen doesn't follow it into your own network. Write an exact version of the image.

**The app ends again and again**

The message has the exit code. If the app writes to a folder of its own as another user than its image names, it may not be allowed to. Look in its documentation for that user, and set `user` in the Compose file or `PUID` and `PGID`, if the app knows those.

**The app is installed, but its address doesn't open**

Check that the name in your DNS leads to the machine.

## Why it is built this way

- **Git first, then the machine.** The machine installs only what Git has, so an app that runs is always in Git too. If the machine came first, an interruption could leave an app that nobody finds again.
- **One commit for each app.** The history shows one line for each install, and the way back is one commit too.
- **Changes instead of a refusal.** Almost no Compose file from the internet fits as it is. To list what is wrong would leave the work to you.
- **No templates from the internet.** The catalog is part of SnakeDen, and each app in it was started for real. [Writing a template](templates.md) explains how to add one.
