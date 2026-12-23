import { traefikFile } from "../../config/app.ts";
import { checkApp } from "../../config/check-app.ts";
import { readEncryptedValues } from "../../config/sops.ts";
import { readTraefik } from "../../config/traefik.ts";
import { whyTooClose } from "../../core/below-den.ts";
import { contentId } from "../../core/content-id.ts";
import type { Den } from "../../core/den.ts";
import {
  changedInGit,
  moreChanges,
  type NewVersion,
  Problem,
  type Progress,
} from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import type { App, Operation } from "../../core/types.ts";
import { type AccessInfo, readAccess } from "./access.ts";
import {
  isCompose,
  isEncrypted,
  isValues,
  placeOf,
  ownFiles,
} from "./settings-files.ts";
import { changedImages, findMistakes } from "./compose-check.ts";

/** One file behind an app, as the page of its settings gets it. */
export type SettingsFile = {
  /** As `gitFile` writes it. */
  file: string;
  /** Its place in the repository. */
  path: string;
  /** Names this content, so that nobody overwrites another one. */
  version: string;
  text: string;
  /** Other apps that are made from this file too. It can't be changed here then. */
  others: string[];
};

/** What the page of the settings gets. */
export type AppSettings = {
  files: SettingsFile[];
  /** The names of the secrets. Missing when they can't be changed here. */
  secrets?: string[];
  /** Another one when any of their values has changed. */
  secretsVersion?: string;
  /** Missing when it isn't a question for this app, or nobody can tell now. */
  access?: AccessInfo;
};

const timeoutMs = 60 * 60_000;
const longestText = 200_000;
/** All of them go to the machine in one message, in which strange characters take more room. */
const longestSecrets = 64 * 1024;

/** The history says this much about new settings, and never what is in them. */
export const settingsWords = (name: string) => ({
  title: `Change the settings of ${name}`,
  action: "settings",
});

type Wanted = {
  files: { file: string; seen: string; text: string }[];
  secrets: { name: string; value: string }[];
  /** The id of the other changes that the person has seen. */
  otherChanges?: unknown;
  /**
   * Called when the app has started with them. Until then, the machine may still go back to the ones from
   * before.
   */
  onInstalled?: () => void;
  /** What Git has already is right too, and the app starts with it. Otherwise that's a mistake. */
  maySame?: true;
};

/** Reads and changes the files in Git that an app is made from. */
export function appSettings({ state, operations }: Den) {
  function findApp(id: string) {
    const found = state.find("apps", id);
    if (!found) throw new Problem("This app doesn't exist anymore.", 404);
    const { entry: app, driver } = found;
    const git = state.findFiles(app);
    if (!git) {
      throw new Problem(
        `The settings of ${app.name} can't be changed here.`,
        409,
      );
    }
    const files = git.files.toSorted(
      (a, b) =>
        placeOf(a.file) - placeOf(b.file) || a.file.localeCompare(b.file),
    );
    return { app, driver, git: { ...git, files } };
  }

  type Git = ReturnType<typeof findApp>["git"];
  /** Those that are text. A picture or a long list isn't something to change here. */
  async function readFiles({ files, driver }: Git) {
    const read = files.filter(({ file }) => !isEncrypted(file));
    const found = await Promise.all(
      read.map(({ file }) =>
        driver
          .readFiles([file])
          .then(([one]) => one)
          .catch((error: unknown) => {
            const isOwn = ownFiles.length > placeOf(file);
            if (error instanceof Problem && error.status === 409 && !isOwn) {
              return undefined;
            }
            throw error;
          }),
      ),
    );
    return found.flatMap((one) => one ?? []);
  }

  return {
    /** The names of the secrets of an app. */
    async secretNames(id: string): Promise<string[]> {
      const { git } = findApp(id);
      const values = git.files.find(({ file }) => isValues(file));
      if (!values) return [];
      const [encrypted] = await git.driver.readFiles([values.file]);
      return readEncryptedValues(encrypted?.text ?? "")?.names ?? [];
    },

    async read(id: string): Promise<AppSettings> {
      const { app, driver, git } = findApp(id);
      // New settings install whatever else Git has, so the page needs to know about that.
      void driver.checkFiles(id);
      const values = git.files.find(({ file }) => isValues(file));
      const [found, [encrypted], access] = await Promise.all([
        readFiles(git),
        values ? git.driver.readFiles([values.file]) : [],
        // The other settings don't need it.
        readAccess(app, git.driver).catch(() => undefined),
      ]);
      const files = found.map(({ file, version, text }): SettingsFile => ({
        file,
        path: file.replace(/^[^:]*:/, ""),
        version,
        text,
        others: git.files.find((one) => one.file === file)!.others,
      }));
      return {
        files,
        ...(driver.sealSecrets && {
          secrets: readEncryptedValues(encrypted?.text ?? "")?.names ?? [],
          secretsVersion: encrypted?.version ?? "",
        }),
        ...(access && { access }),
      };
    },

    /** Saves them in Git and starts to use them. Throws a `Problem` when something speaks against it. */
    async save(id: string, wanted: Wanted): Promise<Operation> {
      const { app, driver, git } = findApp(id);
      const { secrets } = wanted;
      const changes = [...wanted.files];
      for (const { file } of changes) {
        const own = git.files.find((one) => one.file === file);
        // A text that somebody typed would replace the secrets and could be read by everybody.
        if (!own || isEncrypted(file)) {
          throw new Problem(
            `${app.name} isn't made from this file anymore. Open its settings again.`,
            409,
          );
        }
        if (own.others.length > 0) {
          throw new Problem(
            `${own.others.join(", ")} uses this file too, so it can't be changed here.`,
            409,
          );
        }
      }
      requireSeen(app, wanted);

      const values = git.files.find(({ file }) => isValues(file));
      const before = [
        ...(await readFiles(git)),
        // Its names tell whether every variable has a value.
        ...(values ? await git.driver.readFiles([values.file]) : []),
      ];
      if (secrets.length > 0) {
        if (!driver.sealSecrets) {
          throw new Problem(
            `The secrets of ${app.name} can't be changed here.`,
            409,
          );
        }
        const { file, seen, text } = await driver.sealSecrets(app.id, secrets);
        changes.push({ file, seen, text });
        if (!values) before.push({ file, version: "", text: "" });
      }
      // The machine has looked at Git for the secrets, so it may know more by now. What was saved here
      // before is no surprise, and gets installed along with the rest.
      const now = findApp(id);
      requireSeen(now.app, wanted);
      const { undeployed } = now.git;
      const after = before.map((one) => {
        const change = changes.find(({ file }) => file === one.file);
        if (change && change.seen !== one.version) throw changedInGit();
        return { file: one.file, text: change?.text ?? one.text };
      });
      const [mistake] = findMistakes(
        after.filter(isCompose),
        before.filter(isCompose),
      );
      if (mistake) {
        const place = mistake.line ? `Line ${mistake.line}: ` : "";
        throw new Problem(place + mistake.text, 422);
      }
      const [problem] = findProblems(app.id, git.files, after, before);
      if (problem) throw new Problem(problem, 422);
      const known = hostsIn(before);
      const tooClose = whyTooClose(
        state.read().dens,
        hostsIn(after).filter((host) => !known.includes(host)),
      );
      if (tooClose) throw new Problem(tooClose, 422);
      const files = changes.filter(
        ({ text, seen }) => contentId(text) !== seen,
      );
      const words = settingsWords(app.name);
      const about = {
        ...words,
        target: { kind: "app" as const, id: app.id, name: app.name },
        timeoutMs,
      };
      if (files.length === 0) {
        if (!wanted.maySame) {
          throw new Problem("Git has exactly these settings already.", 409);
        }
        // They were saved, and the app didn't get to start with them.
        return operations.start(about, async (progress) => {
          const action = undeployed ? "update" : "restart";
          await driver.changeApp(app.id, action, progress);
          wanted.onInstalled?.();
        });
      }

      const images = changedImages(
        after.filter(isCompose),
        before.filter(isCompose),
      );
      /** Known once Git has the settings. */
      let saved = "";
      const install = (progress: Progress): NewVersion => ({
        files: files.map(({ file }) => file),
        images,
        undeployed,
        settings: {
          contents: Object.fromEntries(
            files.map(({ file, text }) => [file, contentId(text)]),
          ),
          findIn: async (commit) =>
            saved === "" ? undefined : git.driver.findSettings(saved, commit),
        },
        accept: async (replaces) => {
          saved = await git.driver.saveSettings(
            // A name can come from a label, and this has to stay one line.
            {
              files,
              message: words.title.replace(/\s+/g, " "),
              images,
              replaces,
            },
            progress,
          );
        },
        arrived: () => git.driver.updateArrived(saved),
      });
      return operations.start(about, async (progress) => {
        await driver.changeApp(app.id, "update", progress, install(progress));
        wanted.onInstalled?.();
      });
    },
  };
}

/** Throws when the machine would also install changes that nobody has looked at. */
function requireSeen(app: App, wanted: Wanted): void {
  const { otherChanges } = app.settingsInGit ?? {};
  if (otherChanges && otherChanges.id !== wanted.otherChanges) {
    throw moreChanges(app.name);
  }
}

export function settingsApi(den: Den): Api {
  const settings = appSettings(den);
  return {
    "/api/apps/settings": {
      async GET(request) {
        const id = new URL(request.url).searchParams.get("id") ?? "";
        return Response.json(await settings.read(id));
      },

      async POST(request) {
        const body = await readBody(request);
        const secrets = readSecrets(body.secrets);
        const operation = await settings.save(textField(body, "id"), {
          files: readChanges(body.files, secrets.length > 0),
          ...{ secrets, otherChanges: body.otherChanges },
        });
        return Response.json(operation);
      },
    },
  };
}

type Text = { file: string; text: string };

/** The addresses that Traefik leads to the app. */
const hostsIn = (files: Text[]) =>
  files.flatMap(({ file, text }) => {
    if (!file.endsWith(`/${traefikFile}`)) return [];
    const read = readTraefik(text);
    return "traefik" in read
      ? read.traefik.routers.flatMap(({ hosts }) => hosts)
      : [];
  });

/**
 * What the machine would refuse. Something that was wrong before doesn't count, because the app runs with
 * it. Files that nobody can read here are empty for the checks.
 */
function findProblems(
  appId: string,
  all: { file: string }[],
  after: Text[],
  before: Text[],
): string[] {
  const check = (texts: Text[]) => {
    const pathOf = (file: string) =>
      file.replace(/^[^:]*:/, "").slice(appId.length + 1);
    const files = new Map([
      ...all.map(({ file }) => [pathOf(file), ""] as const),
      ...texts.map(({ file, text }) => [pathOf(file), text] as const),
    ]);
    return checkApp(appId, files).flatMap(({ level, file, line, text }) => {
      const name = file.slice(appId.length + 1);
      // The den hasn't read these, so the machine checks them.
      if (level !== "error" || name.startsWith("secrets/")) return [];
      return { text, place: line ? `${name}, line ${line}` : name };
    });
  };
  const known = new Set(check(before).map(({ text }) => text));
  return check(after)
    .filter(({ text }) => !known.has(text))
    .map(({ place, text }) => `${place}: ${text}`);
}

function readSecrets(value: unknown): { name: string; value: string }[] {
  if (value === undefined) return [];
  const secrets = (Array.isArray(value) ? value : [undefined]).map((one) => {
    const { name, value } = (one ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || typeof value !== "string") {
      throw new Problem("The request isn't valid. Reload the page.", 400);
    }
    if (!/^[A-Za-z_]\w{0,99}$/.test(name)) {
      throw new Problem(
        "The name of a secret has only letters, digits and underscores, and doesn't start with a digit.",
        422,
      );
    }
    if (value === "" || value.length > 32_768 || value.includes("\0")) {
      throw new Problem(`${name} needs a value that isn't too long.`, 422);
    }
    return { name, value };
  });
  if (new Set(secrets.map(({ name }) => name)).size < secrets.length) {
    throw new Problem("Each secret can have only one value.", 422);
  }
  const length = secrets.reduce((sum, { value }) => sum + value.length, 0);
  if (length > longestSecrets) {
    throw new Problem(
      "These secrets are too long to save at once. Save them one after the other.",
      413,
    );
  }
  if (secrets.length > 20) {
    throw new Problem("Save 20 secrets at a time at most.", 422);
  }
  return secrets;
}

function readChanges(value: unknown, canBeEmpty: boolean) {
  const changes = (Array.isArray(value) ? value : []).map((one) => {
    const { file, seen, text } = (one ?? {}) as Record<string, unknown>;
    if (
      typeof file !== "string" ||
      typeof seen !== "string" ||
      typeof text !== "string"
    ) {
      throw new Problem("The request isn't valid. Reload the page.", 400);
    }
    if (text.length > longestText) {
      throw new Problem("This file is too large to change here.", 413);
    }
    return { file, seen, text };
  });
  const names = new Set(changes.map(({ file }) => file));
  const isEmpty = changes.length === 0 && !canBeEmpty;
  if (isEmpty || names.size < changes.length) {
    throw new Problem("The request isn't valid. Reload the page.", 400);
  }
  return changes;
}
