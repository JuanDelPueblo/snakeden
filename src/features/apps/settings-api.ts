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
import { changedImages, findMistakes } from "./compose-check.ts";
import { imagesIn } from "./install/images.ts";
import { refuseBlocked } from "./install/update.ts";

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

const timeoutMs = 60 * 60_000;
const longestText = 200_000;

/** The history says this much about new settings, and never what is in them. */
export const settingsWords = (name: string) => ({
  title: `Change the settings of ${name}`,
  action: "settings",
});

/** Reads and changes the files in Git that an app is made from. */
export function settingsApi({ state, operations }: Den): Api {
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
    return { app, driver, git };
  }

  return {
    "/api/apps/settings": {
      async GET(request) {
        const id = new URL(request.url).searchParams.get("id") ?? "";
        const { driver, git } = findApp(id);
        // New settings install whatever else Git has, so the page needs to know about that.
        void driver.checkFiles(id);
        const found = await git.driver.readFiles(
          git.files.map(({ file }) => file),
        );
        const files = found.map(({ file, version, text }, i): SettingsFile => ({
          file,
          path: file.replace(/^[^:]*:/, ""),
          version,
          text,
          others: git.files[i]!.others,
        }));
        return Response.json({ files });
      },

      async POST(request) {
        const body = await readBody(request);
        const { app, driver, git } = findApp(textField(body, "id"));
        state.refuseHeld(app.id);
        const changes = readChanges(body.files);
        for (const { file } of changes) {
          const own = git.files.find((one) => one.file === file);
          if (!own) {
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

        const before = await git.driver.readFiles(
          git.files.map(({ file }) => file),
        );
        const after = before.map((one) => {
          const change = changes.find(({ file }) => file === one.file);
          if (change && change.seen !== one.version) throw changedInGit();
          return { file: one.file, text: change?.text ?? one.text };
        });
        const [mistake] = findMistakes(after, before);
        if (mistake) {
          const place = mistake.line ? `Line ${mistake.line}: ` : "";
          throw new Problem(place + mistake.text, 422);
        }
        const files = changes.filter(
          ({ text, seen }) => contentId(text) !== seen,
        );
        if (files.length === 0) {
          throw new Problem("Git has exactly these settings already.", 409);
        }

        // The start takes the whole file, also what it had before.
        state.sawInGit(app.id, imagesIn(before.map(({ text }) => text)));
        refuseBlocked(state, app, imagesIn(after.map(({ text }) => text)));
        // Going back or a removal can have begun while Git was asked.
        state.refuseHeld(app.id);

        const words = settingsWords(app.name);
        const images = changedImages(after, before);
        /** Known once Git has the settings. */
        let id = "";
        const install = (progress: Progress): NewVersion => ({
          files: files.map(({ file }) => file),
          images,
          undeployed: git.undeployed,
          settings: {
            contents: Object.fromEntries(
              files.map(({ file, text }) => [file, contentId(text)]),
            ),
            findIn: async (commit) =>
              id === "" ? undefined : git.driver.findSettings(id, commit),
          },
          accept: async (replaces) => {
            id = await git.driver.saveSettings(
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
          arrived: () => git.driver.updateArrived(id),
        });
        const operation = operations.start(
          {
            ...words,
            target: { kind: "app", id: app.id, name: app.name },
            timeoutMs,
          },
          (progress) =>
            driver.changeApp(app.id, "update", progress, install(progress)),
        );
        return Response.json(operation);
      },
    },
  };
}

function readChanges(value: unknown) {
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
  if (changes.length === 0 || names.size < changes.length) {
    throw new Problem("The request isn't valid. Reload the page.", 400);
  }
  return changes;
}
