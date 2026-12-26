import { jobIdOf, readAppSettings } from "../../config/app-settings.ts";
import { describeAutomation } from "../../config/change-automations.ts";
import { readImage } from "../../config/image.ts";
import { describeSchedule } from "../../config/schedule-words.ts";
import { buildIdOf, isRecipe } from "../../config/source.ts";
import type { App, Automation } from "../../core/types.ts";

/** The clock of every pretend machine is that of the computer that pretends. */
export const sampleTimeZone = () =>
  Intl.DateTimeFormat().resolvedOptions().timeZone;

/** What app.toml has at its end in some of the pretend apps, by their names. */
export const sampleJobs: Record<string, string> = {
  Nextcloud: `
[[job]]
name = "Look for new files"
service = "app"
command = "php occ files:scan --all"
user = "www-data"
schedule = "0 2 * * *"
`,
  Immich: `
# Before the backup of the machine, which begins at 3
[[job]]
name = "Save the database"
service = "database"
command = "pg_dumpall -U postgres | gzip > /var/lib/postgresql/dump.sql.gz"
schedule = "30 2 * * 1-5"
`,
  "Paperless-ngx": `
# The folder is missing, so each run fails
[[job]]
name = "Export the documents"
service = "web"
command = "document_exporter /export"
schedule = "0 4 * * *"
`,
  Vaultwarden: `
[[job]]
name = "Copy the database"
service = "vaultwarden"
command = "/vaultwarden backup"
`,
  Caddy: `
# Each Sunday, with the newest version of the plugin
[[build]]
name = "Build Caddy"
image = "local/caddy"
folder = "image"
`,
  Linkding: `
[[build]]
name = "Build Linkding"
image = "local/linkding"
repo = "https://github.com/example/linkding"
ref = "newest tag"
`,
};

function textsIn(files: ReadonlyMap<string, string>) {
  const find = (name: string) =>
    [...files].find(([file]) => file.endsWith(`/${name}`))?.[1] ?? "";
  return { settings: find("app.toml"), compose: find("compose.yaml") };
}
export const describeIn = (files: ReadonlyMap<string, string>, id: string) =>
  describeAutomation(textsIn(files), id);

/** The automations that the files of an app have now. Runs from before stay with those that are there still. */
export function automationsIn(
  app: App,
  files: ReadonlyMap<string, string> | undefined,
  before: Automation[],
): Automation[] {
  const own = textsIn(files ?? new Map());
  const { jobs, builds } = readAppSettings(own.settings, () => {});
  const ids = [...jobs.map(jobIdOf), ...builds.map((b) => buildIdOf(b.image))];
  return ids.flatMap((id): Automation[] => {
    const form = describeAutomation(own, id);
    if (!form) return [];
    const { name, when, isOff } = form;
    const build = builds.find(({ image }) => buildIdOf(image) === id);
    const known = before.find((one) => one.id === `${app.id}/${id}`);
    const { source, image = "" } = build ?? {};
    const runs = app.services.find((one) => one.image.startsWith(`${image}:`));
    const next =
      when.by === "schedule" && !isOff
        ? Bun.cron.parse(when.schedule)
        : undefined;
    return [
      {
        ...{ id: `${app.id}/${id}`, appId: app.id },
        ...{ name: `${name} in ${app.name}`, shortName: name },
        ...{ running: known?.running ?? false, canStop: true, hasLog: true },
        ...(known?.since && { since: known.since }),
        ...(isOff && { isOff: true }),
        ...(when.by === "schedule" && {
          schedule: describeSchedule(when.schedule),
        }),
        ...(next && { nextRunAt: next.toISOString() }),
        ...(when.by === "project" && {
          waitsFor: { repo: when.repo, ref: when.ref },
        }),
        ...(build && {
          builds: {
            ...(source && isRecipe(source) && { folder: source.folder }),
            newest: known?.builds?.newest ?? readImage(runs!.image).tag,
          },
        }),
        ...(known?.lastRun && { lastRun: known.lastRun }),
      },
    ];
  });
}

/** What the last run of an automation has said. */
export function sampleLog(id: string, command = ""): string[] {
  if (id.endsWith("/caddy/build")) return folderLog;
  if (id.endsWith("/build")) return buildLog;
  if (/^php occ files:scan/.test(command)) return scanLog;
  if (exportFails.test(command)) {
    return ["CommandError: That path doesn't exist"];
  }
  if (failsIn(command)) return [`sh: ${command.split(" ")[0]}: not found`];
  return ["Starting", "Done"];
}

const exportFails = /^document_exporter \/export\b/;

/** So that a mistake in a command can be tried too. */
export const failsIn = (command: string) =>
  exportFails.test(command) || /oops|\bexit [1-9]/.test(command);
export const failedRun = "Exit code 1. The log has the details.";

const folderLog = [
  "#1 [internal] load build definition from Dockerfile",
  "#2 [build 1/2] FROM docker.io/library/caddy:2.10-builder",
  "#3 [build 2/2] RUN xcaddy build --with github.com/caddy-dns/desec",
  "#4 [stage-1 2/2] COPY --from=build /usr/bin/caddy /usr/bin/caddy",
  "#5 naming to local/caddy:20261220.1 done",
  "Nothing in the image is new, so 20261213.1 stays.",
];
const buildLog = [
  "#1 [internal] load build definition from Dockerfile",
  "#2 [1/4] FROM docker.io/library/python:3.13-slim",
  "#3 [2/4] COPY requirements.txt .",
  "#4 [3/4] RUN pip install -r requirements.txt",
  "#4 12.40 Successfully installed django-5.2.8 waitress-3.0.2",
  "#5 [4/4] COPY . .",
  "#6 exporting to image",
  "#6 naming to local/linkding:v1.44.2 done",
];
const scanLog = [
  "Starting scan for user 1 out of 2 (sam)",
  "Starting scan for user 2 out of 2 (kim)",
  "| Folders | Files | Errors | Elapsed time |",
  "| 412     | 18204 | 0      | 00:00:47     |",
];
