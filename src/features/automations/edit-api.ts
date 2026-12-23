import { jobIdOf, readAppSettings } from "../../config/app-settings.ts";
import { composeFile, settingsFile } from "../../config/app.ts";
import {
  addAutomation,
  type AutomationForm,
  changeAutomation,
  type ChangedFiles,
  describeAutomation,
  partsOf,
  removeAutomation,
  switchAutomation,
  type When,
  type Work,
} from "../../config/change-automations.ts";
import type { AutomationFiles } from "../../config/only-automations.ts";
import { isSchedule } from "../../config/schedule.ts";
import { isLocalImage } from "../../config/source.ts";
import { contentId } from "../../core/content-id.ts";
import type { Den } from "../../core/den.ts";
import {
  changedInGit,
  type DescribeImage,
  type FileInGit,
  Problem,
} from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import type { App, Automation, Operation } from "../../core/types.ts";
import {
  type AppInGit,
  checkNewFiles,
  findAppInGit,
  type NewFiles,
  readTexts,
  saveNewFiles,
} from "../apps/save-files.ts";
import { isValues } from "../apps/settings-files.ts";

/** What the form for an automation gets. */
export type AutomationOptions = {
  /** The id of the app that they are about. */
  app: string;
  parts: { name: string; image: string }[];
  /** Set for one that is there. `seen` names what the form shows of it. */
  automation?: AutomationForm & { seen: string };
};
/** What the files in Git would look like, or the change that has begun and the automation that it's about. */
export type AutomationPreview = {
  files: { path: string; before: string; after: string }[];
};
export type SavedAutomation = Operation & {
  /** Its id once the machine has it. */
  automation: string;
  /** As in `AutomationOptions`. */
  seen: string;
};
/** Missing for a time that never comes. */
export type NextRun = { at?: string };

/** Adds, changes and removes automations in the files of their app in Git. */
export const editAutomationsApi =
  (describeImage: DescribeImage) =>
  (den: Den): Api => {
    const { state } = den;

    function findAutomation(id: string): { automation: Automation; app: App } {
      const automation = state.find("automations", id)?.entry;
      if (!automation) {
        throw new Problem("This automation doesn't exist anymore.", 404);
      }
      const { appId } = automation;
      const app = appId && state.find("apps", appId)?.entry;
      if (!app) {
        throw new Problem(`${automation.name} can't be changed here.`, 409);
      }
      return { automation, app };
    }

    /** What an automation is called among those of its app. */
    const ownId = ({ id }: Automation) => id.split("/").at(-1)!;

    /** The app, once nothing is in the way of a change. */
    function open(appId: string, automation?: Automation): AppInGit {
      const found = findAppInGit(state, appId);
      const { app } = found;
      if (!app.automations) {
        throw new Problem(
          `The machine of ${app.name} can't do this yet. Install the update of its system first.`,
          409,
        );
      }
      if (automation?.running) {
        throw new Problem(
          `${automation.name} is running. Stop it, or try again when it's done.`,
          409,
        );
      }
      // They would be installed too, and the app would stop for them.
      const isWaiting =
        app.settingsInGit?.otherChanges ||
        app.updates?.some((one) => one.accepted && !one.settings);
      if (isWaiting) {
        throw new Problem(
          `Git has other changes for ${app.name}. Install them first, and try again.`,
          409,
        );
      }
      return found;
    }

    async function read({ git }: AppInGit) {
      const values = git.files.find(({ file }) => isValues(file));
      const [texts, encrypted] = await Promise.all([
        readTexts(git),
        // Its names tell whether every variable has a value.
        values ? git.driver.readFiles([values.file]) : [],
      ]);
      const compose = texts.find(({ file }) =>
        file.endsWith(`/${composeFile}`),
      );
      if (!compose) {
        throw new Problem("Git doesn't have the files of this app.", 409);
      }
      const place = compose.file.slice(0, -composeFile.length) + settingsFile;
      const settings = texts.find(({ file }) => file === place) ?? {
        ...{ file: place, version: "", text: "" },
      };
      return {
        compose,
        settings,
        all: [...texts, ...encrypted],
        files: { settings: settings.text, compose: compose.text },
      };
    }

    /**
     * Git can have a new automation that the machine couldn't take over. Whoever corrects it in the form
     * sends it again, and it takes the place of the one from before.
     */
    function withoutUnfinished(
      { id: appId }: App,
      files: AutomationFiles,
      ids: (string | undefined)[],
    ): ChangedFiles {
      const known = state.read().automations.map(({ id }) => id);
      const id = ids.find(
        (one) =>
          one !== undefined &&
          !known.includes(`${appId}/${one}`) &&
          describeAutomation(files, one),
      );
      return id === undefined ? files : removeAutomation(files, id);
    }

    /** What a change does to the files, if the machine would take them. */
    async function plan(
      found: AppInGit,
      edit: (files: AutomationFiles) => ChangedFiles,
    ): Promise<NewFiles & { files: AutomationFiles }> {
      const { compose, settings, all, files } = await read(found);
      const next = edit(files);
      if ("mistake" in next) throw new Problem(next.mistake, 422);
      const changes = [
        { ...compose, now: next.compose },
        { ...settings, now: next.settings },
      ].flatMap(({ file, version, text, now }) =>
        now === text ? [] : [{ file, seen: version, text: now }],
      );
      for (const { file } of changes) {
        const others =
          found.git.files.find((one) => one.file === file)?.others ?? [];
        if (others.length > 0) {
          throw new Problem(
            `${others.join(", ")} uses this file too, so it can't be changed here.`,
            409,
          );
        }
      }
      const isNew = settings.version === "" && next.settings !== "";
      const before: FileInGit[] = [...all, ...(isNew ? [settings] : [])];
      const after = before.map(({ file, text }) => ({
        file,
        text: changes.find((one) => one.file === file)?.text ?? text,
      }));
      checkNewFiles(den, found, { before, after });
      return { before, after, changes, files: next };
    }

    /** The digest too, so that it always is the same one. */
    async function exact(image: string): Promise<string> {
      if (!/^[a-z0-9][\w./:@-]{0,300}$/i.test(image)) {
        throw new Problem("Write the image like postgres:18.1.", 422);
      }
      return isLocalImage(image) ? image : (await describeImage(image)).image;
    }

    return {
      "/api/automations/options": {
        async GET(request) {
          const { searchParams } = new URL(request.url);
          const id = searchParams.get("automation");
          const one = id ? findAutomation(id) : undefined;
          const appId = one?.app.id ?? searchParams.get("app") ?? "";
          const { files } = await read(findAppInGit(state, appId));
          const form = one && describeAutomation(files, ownId(one.automation));
          if (one && !form) {
            throw new Problem("This automation isn't in Git anymore.", 404);
          }
          const options: AutomationOptions = {
            app: appId,
            parts: partsOf(files.compose),
            ...(form && { automation: { ...form, seen: nameOf(form) } }),
          };
          return Response.json(options);
        },
      },

      "/api/automations/next": {
        async GET(request) {
          const { searchParams } = new URL(request.url);
          const app = state.find("apps", searchParams.get("app") ?? "")?.entry;
          const schedule = searchParams.get("schedule") ?? "";
          if (!isSchedule(schedule)) {
            throw new Problem(
              "Write the five fields minute, hour, day, month and weekday, such as 0 4 * * 1, for a time that exists.",
              422,
            );
          }
          const tz = app?.automations?.timeZone;
          const next = tz && Bun.cron.parse(schedule, new Date(), { tz });
          return Response.json({
            ...(next && { at: next.toISOString() }),
          } satisfies NextRun);
        },
      },

      "/api/automations/save": {
        async POST(request) {
          const body = await readBody(request);
          const { name, when, work } = readForm(body);
          const one =
            typeof body.id === "string" ? findAutomation(body.id) : undefined;
          const found = open(
            one?.app.id ?? textField(body, "app"),
            one?.automation,
          );
          const { app } = found;
          const own = one && ownId(one.automation);
          const tried = readTried(body.tried);
          if (work?.kind === "image") {
            const { files } = await read(found);
            const old = own ? describeAutomation(files, own)?.work : undefined;
            const isSame = old?.kind === "image" && old.image === work.image;
            if (!isSame) work.image = await exact(work.image);
          }
          const changed = await plan(found, (files) => {
            if (!own) {
              if (work?.kind === "command" || (work && "part" in work)) {
                const id = app.id.split("/").at(-1)!;
                const left = [tried?.id, idOf(files, name)];
                const rest = withoutUnfinished(app, files, left);
                if ("mistake" in rest) return rest;
                return addAutomation(rest, id, { name, when, work });
              }
              throw invalid();
            }
            // After a try that failed, Git can have it as it was sent then.
            const id = describeAutomation(files, own)
              ? own
              : (tried?.id ?? own);
            const now = describeAutomation(files, id);
            const seen = [body.seen, tried?.seen];
            if (now && !seen.includes(nameOf(now))) throw changedInGit();
            return changeAutomation(files, id, { name, when, work });
          });
          if (body.preview === true) {
            const { before, changes } = changed;
            return Response.json({
              files: changes.map(({ file, text }) => ({
                path: file.replace(/^[^:]*:/, ""),
                before: before.find((one) => one.file === file)?.text ?? "",
                after: text,
              })),
            } satisfies AutomationPreview);
          }
          const operation = saveNewFiles(
            ...([den, found, changed] as const),
            {
              title: own
                ? `Change the automation ${name} of ${app.name}`
                : `Add the automation ${name} to ${app.name}`,
              action: own ? "change-automation" : "add-automation",
            },
            { leavesStopped: true },
          );
          const id = idOf(changed.files, name) ?? own!;
          return Response.json({
            ...operation,
            automation: `${app.id}/${id}`,
            seen: nameOf(describeAutomation(changed.files, id)!),
          } satisfies SavedAutomation);
        },
      },

      "/api/automations/switch": {
        async POST(request) {
          const body = await readBody(request);
          const { automation, app } = findAutomation(textField(body, "id"));
          const { on } = body;
          if (typeof on !== "boolean") throw invalid();
          const found = open(app.id, automation);
          const { shortName = automation.name } = automation;
          return Response.json(
            saveNewFiles(
              den,
              found,
              await plan(found, (files) =>
                switchAutomation(files, ownId(automation), on),
              ),
              {
                title: `Turn ${on ? "on" : "off"} the automation ${shortName} of ${app.name}`,
                action: `turn-${on ? "on" : "off"}-automation`,
              },
              { leavesStopped: true },
            ),
          );
        },
      },

      "/api/automations/remove": {
        async POST(request) {
          const body = await readBody(request);
          const { automation, app } = findAutomation(textField(body, "id"));
          const found = open(app.id, automation);
          const { shortName = automation.name } = automation;
          const image =
            typeof body.image === "string" && body.image.trim()
              ? await exact(body.image.trim())
              : undefined;
          return Response.json(
            saveNewFiles(
              den,
              found,
              await plan(found, (files) =>
                removeAutomation(files, ownId(automation), image),
              ),
              {
                title: `Remove the automation ${shortName} from ${app.name}`,
                action: "remove-automation",
              },
              { leavesStopped: true },
            ),
          );
        },
      },
    };
  };

const invalid = () =>
  new Problem("The request isn't valid. Reload the page.", 400);

/** Another one when somebody has changed anything that the form shows. */
const nameOf = (form: AutomationForm) => contentId(JSON.stringify(form));

/** What the machine calls the job with this name, when these files have one. */
function idOf(files: AutomationFiles, name: string): string | undefined {
  const { jobs } = readAppSettings(files.settings, () => {});
  const job = jobs.find((one) => one.name === name);
  return job && jobIdOf(job);
}

function readForm(body: Record<string, unknown>): {
  name: string;
  when: When;
  work?: Work | NonNullable<AutomationForm["work"]>;
} {
  const name = textField(body, "name").trim();
  const when = asFields(body.when);
  const work = body.work === undefined ? undefined : asFields(body.work);
  return {
    name,
    when: readWhen(when),
    ...(work && { work: readWork(work) }),
  };
}

/** The answer to the last try of the same form. */
function readTried(value: unknown): { id: string; seen: string } | undefined {
  if (value === undefined) return undefined;
  const tried = asFields(value);
  const id = textField(tried, "automation").split("/").at(-1)!;
  return { id, seen: textField(tried, "seen") };
}

function readWhen(when: Record<string, unknown>): When {
  switch (when.by) {
    case "schedule":
      return { by: "schedule", schedule: textField(when, "schedule").trim() };
    case "project":
      return {
        by: "project",
        repo: textField(when, "repo").trim(),
        ref: textField(when, "ref").trim(),
      };
    case "hand":
      return { by: "hand" };
    default:
      throw invalid();
  }
}

function readWork(
  work: Record<string, unknown>,
): Work | NonNullable<AutomationForm["work"]> {
  const { command } = work;
  if (typeof command !== "string" || command.length > 8000) throw invalid();
  // A browser sends the line breaks of Windows from some fields.
  const text = command.replaceAll("\r\n", "\n");
  if (!text.trim() || text.includes("\0")) {
    throw new Problem("Write a command first.", 422);
  }
  const part = work.part === undefined ? undefined : textField(work, "part");
  if (work.kind === "command" && part) {
    const user = typeof work.user === "string" ? work.user.trim() : "";
    return { kind: "command", part, command: text, ...(user && { user }) };
  }
  if (work.kind !== "image") throw invalid();
  const image = textField(work, "image").trim();
  return { kind: "image", image, command: text, ...(part && { part }) };
}

function asFields(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}
