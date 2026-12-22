# Writing a template

A template describes one app that SnakeDen can install. It says which questions the person has to answer, and how the app runs. This page explains how to write one and how to test it.

A template is a folder in `templates` with two files:

| File            | What it holds                                                        |
| --------------- | -------------------------------------------------------------------- |
| `template.toml` | What the app is, the questions, the secrets and the folders it needs |
| `compose.yaml`  | A Compose file with placeholders for the answers                     |

## Prerequisites

- [Bun](https://bun.com) 1.5 or later, and this repository with its packages installed. The [README](../README.md) has the commands.
- Docker with Compose 2.20 or later, and enough space for the images of the app.
- The Compose file that the makers of the app recommend, and the number of its newest stable version.

## Steps

The example adds an app named Notes.

1. Create the folder. Its name is the id of the template, in small letters, digits and hyphens:

   ```bash
   mkdir templates/notes
   ```

2. Write `templates/notes/template.toml`:

   ```toml
   name = "Notes"
   description = "Keeps your notes in one place"
   group = "Documents"
   icon = "notes.png"
   website = "https://notes.example.com"
   service = "notes"
   port = 8080
   after = "Open Notes and create your account."

   [data]
   folders = ["config", "database"]

   [[question]]
   id = "files"
   kind = "folder"
   label = "Where are your files?"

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
         TZ: "{{time_zone}}"
         PUBLIC_URL: "{{url}}"
         DATABASE_URL: postgres://notes:${DB_PASSWORD}@database/notes
       volumes:
         - "{{data}}/config:/config"
         - "{{files}}:/files"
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
         POSTGRES_DB: notes
         POSTGRES_PASSWORD: ${DB_PASSWORD}
       volumes:
         - "{{data}}/database:/var/lib/postgresql"
       healthcheck:
         test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "notes"]
         interval: 30s
         timeout: 5s
         retries: 3
         start_period: 1m
         start_interval: 1s
   ```

4. Add the two files to `src/features/apps/install/catalog.ts`, in the same way as the others. The imports make them part of the build.

5. Add a trial to `scripts/test-templates.ts`. It names the main page of the app, writes something, and finds it again after a restart.

6. Check the template:

   ```bash
   bun test src/features/apps/install
   ```

7. Start the app for real. The command downloads the images, starts the app twice on the same data, and removes everything that it made:

   ```bash
   bun scripts/test-templates.ts notes
   ```

## template.toml

| Key                  | Meaning                                                                                                                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`               | The name of the app, as its makers write it                                                                                                                                                                                              |
| `description`        | One short sentence without a period                                                                                                                                                                                                      |
| `group`              | The group in which the app appears, such as "Media"                                                                                                                                                                                      |
| `icon`               | The name of a file in [dashboard-icons](https://github.com/homarr-labs/dashboard-icons), such as `jellyfin.png`                                                                                                                          |
| `website`            | The website of the app                                                                                                                                                                                                                   |
| `service`            | The service in `compose.yaml` that people open                                                                                                                                                                                           |
| `port`               | The port on which this service listens inside its container                                                                                                                                                                              |
| `after`              | Optional. One or two sentences that say what to do first after the install. They stay on the page of the app, on every device, until someone presses "Done". If the app starts with a known password, they have to say how to change it. |
| `after_is_important` | Optional. With `true`, `after` looks like a warning. Use it only when strangers could get in until someone does what it says, for example because the app has a known password or lets everyone create an account.                       |

### Data

`[data]` describes the folder that belongs to the app.

| Key       | Meaning                                                                                                                                                                                  |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `folders` | The folders in it. The den creates them before the first start. `compose.yaml` has to use each of them.                                                                                  |
| `owner`   | Optional. The user and group that own these folders, such as `"1000:1000"`. The default is root. Set it only for an image that runs as another user and doesn't change the owner itself. |

### Questions

Each `[[question]]` becomes a field of the form. Ask only what nobody can guess, and give a default wherever a sensible one exists.

| Key        | Meaning                                                                                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`       | The name of the placeholder, in small letters, digits and underscores                                                                               |
| `kind`     | `folder`, `text`, `password`, `choice` or `time-zone`                                                                                               |
| `label`    | A short question or a noun                                                                                                                          |
| `hint`     | Optional. A real consequence of the answer, or a step that follows from it                                                                          |
| `default`  | Optional. The answer that the form starts with. A password can't have one.                                                                          |
| `options`  | Only for a choice: a list such as `[{ value = "eng", label = "English" }]`                                                                          |
| `optional` | Optional. With `true`, the answer can stay empty. The list item or the setting with its placeholder is then left out. A password can't be optional. |

The den refuses folders of the operating system such as `/etc`, and passwords with fewer than 8 characters.

### Secrets

The den makes up a value of letters and digits for each `[[secret]]` and keeps it outside of Git.

| Key      | Meaning                                                     |
| -------- | ----------------------------------------------------------- |
| `name`   | The name of the variable in capitals, such as `DB_PASSWORD` |
| `length` | Optional. From 16 to 128 characters. The default is 32.     |

Use a secret for everything that the person never has to type. Use a question of the kind `password` for a password that the person needs to log in.

## compose.yaml

The file is a normal Compose file with these placeholders:

| Placeholder      | What the den puts there                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| `{{data}}`       | The full path of the folder that belongs to the app                                                              |
| `{{url}}`        | The full address of the app without a slash at the end, such as `https://notes.example.com`                      |
| `{{host}}`       | Only the host name, such as `notes.example.com`                                                                  |
| `{{time_zone}}`  | The time zone, such as `Europe/Berlin`                                                                           |
| `{{files}}`      | The answer to the question with the id `files`                                                                   |
| `${DB_PASSWORD}` | The secret with this name. A password question with the id `admin_password` is available as `${ADMIN_PASSWORD}`. |

A value that has a placeholder needs quotes, because YAML gives curly brackets a meaning of their own. The den writes the answers as text, so quotes or colons in an answer can't change the file.

The file has to follow these rules. The den refuses a template that breaks one of them.

- Each image has an exact version. `latest` isn't allowed, and neither is a tag without a number. Prefer `1.4.2` over `1`, because a new version should arrive as an update that somebody accepts.
- Each service has `restart: unless-stopped` and a health check, even if its image has one built in.
- Each volume is one line that starts with `{{data}}/` and a folder from `folders`, or with the placeholder of a folder question. Named volumes aren't allowed, because nobody would find the data in them.
- The file has only `services` at the top level. It has no `container_name`, `ports`, `labels`, `networks` or `env_file`, and no anchors. The den adds the address and everything that belongs to it.

These points aren't checked, but they matter:

- Use the versions of the database and the cache that the makers of the app recommend for this version.
- Look for a `VOLUME` in the images. Docker keeps the data of a path that has one and isn't listed in `volumes` in a place without a name.
- Give a slow app a long `start_period`. It only sets how long failures don't count, so an app that is ready earlier doesn't wait for it. `start_interval` lets the check notice that quickly.
- Write a dollar sign in a command as `$$`. Compose takes a single one for the start of a variable.

## Troubleshooting

**"needs quotes around values that start with {{"**

Put the whole value in quotes: `"{{data}}/config:/config"`.

**"There's no question for {{...}}"**

The placeholder is misspelled, has spaces inside its brackets, or lacks its question in `template.toml`.

**The app never becomes healthy**

The test prints the end of the log when it fails. If the log looks fine, the health check itself often doesn't work, for example because the image has no `curl`. Start the image on its own and try the command in it:

```bash
docker run --rm --entrypoint sh example/notes:1.4.2 -c "command -v curl wget"
```

**The log says "permission denied"**

The image runs as a user that may not write to the folders. Find out which user it is, and set `owner` to it:

```bash
docker run --rm --entrypoint id example/notes:1.4.2
```

**An earlier test was interrupted**

It left its containers and its folder behind. Remove them:

```bash
docker compose -p dentest-tpl-notes down --volumes
docker network rm dentest-tpl-outside
sudo rm -r /tmp/dentest-tpl-notes-*
```
