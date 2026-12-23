import { jobIdOf, readAppSettings } from "../../config/app-settings.ts";
import { describeAutomation } from "../../config/change-automations.ts";
import { describeSchedule } from "../../config/schedule-words.ts";
import { buildIdOf } from "../../config/source.ts";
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
            ...build.source,
            newest: known?.builds?.newest ?? "v1.44.2",
          },
        }),
        ...(known?.lastRun && { lastRun: known.lastRun }),
      },
    ];
  });
}

/** What the last run of an automation has said. */
export function sampleLog(id: string, command = ""): string[] {
  if (id.endsWith("/build")) return buildLog;
  if (/^php occ files:scan/.test(command)) return scanLog;
  if (failsIn(command)) return [`sh: ${command.split(" ")[0]}: not found`];
  return ["Starting", "Done"];
}

/** So that a mistake in a command can be tried too. */
export const failsIn = (command: string) => /oops|\bexit [1-9]/.test(command);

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
