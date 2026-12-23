import { readEncryptedValues } from "../../config/sops.ts";
import type { Den } from "../../core/den.ts";
import { changedInGit, moreChanges, Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import { type AccessInfo, readAccess } from "./access.ts";
import { keepsRunning } from "./keeps-running.ts";
import {
  checkNewFiles,
  findAppInGit,
  readTexts,
  saveNewFiles,
} from "./save-files.ts";
import { isEncrypted, isValues } from "./settings-files.ts";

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

const longestText = 200_000;
/** All of them go to the machine in one message, in which strange characters take more room. */
const longestSecrets = 64 * 1024;

/** The history says this much about new settings, and never what is in them. */
export const settingsWords = (name: string) => ({
  title: `Change the settings of ${name}`,
  action: "settings",
});

/** Reads and changes the files in Git that an app is made from. */
export function settingsApi(den: Den): Api {
  const { state } = den;
  return {
    "/api/apps/settings": {
      async GET(request) {
        const id = new URL(request.url).searchParams.get("id") ?? "";
        const { app, driver, git } = findAppInGit(state, id);
        // New settings install whatever else Git has, so the page needs to know about that.
        void driver.checkFiles(id);
        const values = git.files.find(({ file }) => isValues(file));
        const [found, [encrypted], access] = await Promise.all([
          readTexts(git),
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
        const answer: AppSettings = {
          files,
          ...(driver.sealSecrets && {
            secrets: readEncryptedValues(encrypted?.text ?? "")?.names ?? [],
            secretsVersion: encrypted?.version ?? "",
          }),
          ...(access && { access }),
        };
        return Response.json(answer);
      },

      async POST(request) {
        const body = await readBody(request);
        const found = findAppInGit(state, textField(body, "id"));
        const { app, driver, git } = found;
        const secrets = readSecrets(body.secrets);
        const changes = readChanges(body.files, secrets.length > 0);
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
        const { otherChanges } = app.settingsInGit ?? {};
        if (otherChanges && otherChanges.id !== body.otherChanges) {
          throw moreChanges(app.name);
        }

        const values = git.files.find(({ file }) => isValues(file));
        const before = [
          ...(await readTexts(git)),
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
          const { file, seen, text } = await driver.sealSecrets(
            app.id,
            secrets,
          );
          changes.push({ file, seen, text });
          if (!values) before.push({ file, version: "", text: "" });
        }
        const after = before.map((one) => {
          const change = changes.find(({ file }) => file === one.file);
          if (change && change.seen !== one.version) throw changedInGit();
          return { file: one.file, text: change?.text ?? one.text };
        });
        checkNewFiles(den, found, { before, after });
        const words = settingsWords(app.name);
        const isCalm = keepsRunning(
          app,
          changes.map(({ file, text }) => ({
            path: file,
            before: before.find((one) => one.file === file)?.text ?? "",
            after: text,
          })),
          secrets,
        );
        const operation = saveNewFiles(
          den,
          found,
          { before, after, changes },
          words,
          isCalm ? { leavesStopped: true } : {},
        );
        return Response.json(operation);
      },
    },
  };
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
