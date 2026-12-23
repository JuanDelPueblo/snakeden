# Writing a template

A template describes one app of the catalog. It is a folder in `templates` with the files that the app gets in the [config repo](config-repo.md), and one more file with the questions. This page explains how to write one and how to test it.

| File            | What it holds                                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose.yaml`  | The Compose file of the app, with placeholders for the answers                                                                                      |
| `app.toml`      | Optional. What [`app.toml`](config-repo.md#apptoml) needs besides `updates`, `name`, `needs` and `ports`, such as `owner`.                          |
| `traefik.yaml`  | Optional. Middlewares that other apps use, below `http.middlewares`. The den adds the address of the app.                                           |
| Other files     | Optional. Files that the Compose file mounts, such as `./configuration.yml`. They can have the placeholders `{{url}}`, `{{host}}` and `{{domain}}`. |
| `template.toml` | The questions, the passwords and what to do first                                                                                                   |

The den writes the address of the app into `traefik.yaml`, because it depends on the other apps of the machine: the new app gets the same entry points and the same way to certificates.

## Prerequisites

- [Bun](https://bun.com) 1.5 or later, and this repository with its packages installed. The [README](../README.md) has the commands.
- The Compose file that the makers of the app recommend, and the number of its newest stable version.
- For the last step, Linux with root rights, Docker with Compose, [SOPS](https://github.com/getsops/sops), [age](https://age-encryption.org), and enough space for the images.

## Steps

The example adds an app named Notes.

1. Create the folder. Its name is the id of the template, in small letters, digits and dashes:

   ```bash
   mkdir templates/notes
   ```

2. Write `templates/notes/template.toml`:

   ```toml
   website = "https://notes.example.com"
   service = "notes"
   port = 8080
   first_step = "Open Notes and create your account."
   open_until_then = true

   [[question]]
   id = "files"
   kind = "folder"
   label = "Where are your files?"
   example = "notes"

   [[secret]]
   name = "DB_PASSWORD"
   ```

3. Write `templates/notes/compose.yaml`:

   ```yaml
   services:
     notes:
       image: example/notes:1.4.2
       restart: unless-stopped
       depends_on:
         database:
           condition: service_healthy
       environment:
         TZ: ${TZ}
         PUBLIC_URL: "{{url}}"
         DATABASE_URL: postgres://notes:${DB_PASSWORD}@database/notes
       volumes:
         - ${APP_DATA}/config:/config
         - "{{files}}:/files"
       networks: [default, proxy]
       labels:
         homepage.name: Notes
         homepage.group: Documents
         homepage.icon: notes.png
         homepage.description: Keeps your notes in one place
       healthcheck:
         test: ["CMD", "curl", "-fsS", "http://localhost:8080/health"]
         interval: 30s
         timeout: 10s
         retries: 3
         start_period: 2m
         start_interval: 2s

     database:
       image: postgres:18.7
       restart: unless-stopped
       environment:
         POSTGRES_USER: notes
         POSTGRES_PASSWORD: ${DB_PASSWORD}
       volumes:
         - ${APP_DATA}/database:/var/lib/postgresql
       healthcheck:
         test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "notes"]
         interval: 30s
         timeout: 5s
         retries: 3
         start_period: 1m
         start_interval: 1s

   networks:
     proxy:
       external: true
   ```

4. Add the files to `src/features/apps/install/catalog.ts`, in the same way as the others. The imports make them part of the build.

5. Run the tests. They fill in the template with all answers and with as few as possible, and run every check of the config repo on the result:

   ```bash
   bun test src/features/apps/install
   ```

6. Look up the images, and let Docker Compose read the files. This starts nothing:

   ```bash
   bun scripts/check-templates.ts notes
   ```

   It prints each image with its digest, and what is wrong.

7. Add a trial to `scripts/test-templates.ts`. It names the main page of the app, writes something, and finds it again after a restart.

8. Start the app for real:

   ```bash
   sudo env "PATH=$PATH" bun scripts/test-templates.ts notes
   ```

   This takes the same way as an install: the plan of the den, encrypted passwords, the engine of the agent, and Traefik in front of the app. It then removes everything that it made. The last line of each app says "works" with the memory that it needs.

## template.toml

| Key               | Meaning                                                                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `website`         | The website of the app                                                                                                                                                                         |
| `service`         | The service that people open. It has the name of the folder, because all apps of a machine share the network `proxy`, and no name may be there twice.                                          |
| `port`            | The port on which this service listens in its container                                                                                                                                        |
| `first_step`      | One or two sentences that say what to do first after the install. If the app starts with a known password, they have to say how to change it.                                                  |
| `open_until_then` | Optional. With `true`, `first_step` looks like a warning. Use it only when a stranger could get in until someone does what it says, for example because the first visitor creates the account. |
| `login_hint`      | Optional. One sentence about what stops working behind a login, such as the app on a phone. The form then doesn't propose "After a login".                                                     |

The name, the group, the icon and the description come from the `homepage` labels of the service. The description is one short sentence without a period. The icon is the name of a file in [dashboard-icons](https://github.com/homarr-labs/dashboard-icons).

### Questions

Each `[[question]]` becomes a field of the form. Ask only what nobody can guess, and give a default wherever a sensible one exists.

| Key        | Meaning                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`       | The name of the placeholder, in small letters, digits and underscores                                                                                                                             |
| `kind`     | `folder`, `text`, `password` or `choice`                                                                                                                                                          |
| `label`    | A short question or a noun                                                                                                                                                                        |
| `hint`     | Optional. A real consequence of the answer, or a step that follows from it                                                                                                                        |
| `example`  | Only for a folder, and needed there: a name that fits, such as `photos`. The empty field shows it as `/mnt/tank/photos`.                                                                          |
| `default`  | Optional. The answer that the form starts with. A password can't have one. `"{{lan}}"` stands for the address of the machine in `machine.toml`, if that is one at home.                           |
| `format`   | Optional, only for a text: `name`, `email` or `lan`, which is an address at home. Use it when the answer stands inside of another file in the Compose file, where a quote could change that file. |
| `hash`     | Optional, only for a password: `argon2id`. The machine then gets only a hash.                                                                                                                     |
| `options`  | Only for a choice: a list such as `[{ value = "eng", label = "English" }]`                                                                                                                        |
| `optional` | Optional. With `true`, the answer can stay empty. The list item or the setting with its placeholder is then left out. A password can't be optional.                                               |

A folder without `optional` can stay empty too. The app then gets a folder in its own data, with the id of the question as its name.

### Secrets

The den makes up a value of letters and digits for each `[[secret]]`.

| Key      | Meaning                                                     |
| -------- | ----------------------------------------------------------- |
| `name`   | The name of the variable in capitals, such as `DB_PASSWORD` |
| `length` | Optional. From 16 to 128 characters. The default is 32.     |

Use a secret for everything that the person never has to type. Use a question of the kind `password` for a password that the person needs to log in.

## Placeholders

| Placeholder      | What the den puts there                                                                                                             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `{{url}}`        | The full address of the app without a slash at the end, such as `https://notes.example.com`                                         |
| `{{host}}`       | Only the host name, such as `notes.example.com`                                                                                     |
| `{{domain}}`     | The host name without its first part, such as `example.com`                                                                         |
| `{{files}}`      | The answer to the question with the id `files`                                                                                      |
| `${DB_PASSWORD}` | Stays as it is, and the machine fills it in. A question of the kind `password` with the id `admin_password` is `${ADMIN_PASSWORD}`. |

The [variables of the agent](config-repo.md#composeyaml) such as `${APP_DATA}` and `${TZ}` stay as they are too.

A value that has a placeholder needs quotes, because YAML gives curly brackets a meaning of their own. The den writes the answers as text, so quotes or colons in an answer can't change the file.

## What to watch for

The tests refuse most mistakes. These points need your eyes:

- Write an exact version, such as `1.4.2`. The usual rules of Renovate then find new ones, and nothing has to be added for the app.
- Use the versions of the database and the cache that the makers of the app recommend for this version.
- Mount every folder that an image declares as a volume. `check-templates.ts` names the ones that are missing.
- Put what the app can download again into `${APP_CACHE}`, such as models. Leave thumbnails and the like in `${APP_DATA}`, if the app remembers in its database that they are there. What is in `${APP_CACHE}` isn't in snapshots and backups.
- Give a slow app a long `start_period`. It only sets how long failures don't count, so an app that is ready earlier doesn't wait for it. `start_interval` lets the check notice that quickly.
- Write a dollar sign in a command as `$$`. Compose takes a single one for the start of a variable.

## Troubleshooting

**"There's no question for {{...}}"**

The placeholder is misspelled, or its question is missing in `template.toml`.

**The app never becomes healthy**

The test prints the end of the log when it fails. If the log looks fine, the health check itself often doesn't work, for example because the image has no `curl`. Start the image on its own and look for a program that it has:

```bash
docker run --rm --entrypoint sh example/notes:1.4.2 -c "command -v curl wget"
```

**The log says "permission denied"**

The program in the image runs as a user that may not write to a folder. New folders belong to [the user that the image names](config-repo.md#composeyaml), but some programs change to another one. Find out which user it is, and set `owner` to it in `app.toml`:

```bash
docker run --rm --entrypoint id example/notes:1.4.2
```

**An earlier test was interrupted**

It left its containers and its folders behind. Remove them:

```bash
docker rm --force $(docker ps --all --quiet --filter label=com.docker.compose.project=notes)
docker rm --force dentest-tpl-traefik-traefik-1
sudo rm -r /tmp/templates-* /mnt/dentest-templates
```
