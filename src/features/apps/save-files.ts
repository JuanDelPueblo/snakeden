import { traefikFile } from "../../config/app.ts";
import { checkApp } from "../../config/check-app.ts";
import { readTraefik } from "../../config/traefik.ts";
import { whyTooClose } from "../../core/below-den.ts";
import { contentId } from "../../core/content-id.ts";
import type { Den } from "../../core/den.ts";
import {
  type FileInGit,
  type NewVersion,
  Problem,
  type Progress,
} from "../../core/drivers.ts";
import type { LiveState } from "../../core/state.ts";
import type { Operation } from "../../core/types.ts";
import { changedImages, findMistakes } from "./compose-check.ts";
import { isCompose, isEncrypted, ownFiles, placeOf } from "./settings-files.ts";

// How the files in Git change that an app is made from: with one commit, and then on the machine.

const timeoutMs = 60 * 60_000;

/** An app whose files can be changed here, and who does it. */
export type AppInGit = ReturnType<typeof findAppInGit>;

export function findAppInGit(state: LiveState, id: string) {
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
    (a, b) => placeOf(a.file) - placeOf(b.file) || a.file.localeCompare(b.file),
  );
  return { app, driver, git: { ...git, files } };
}

/** Those that are text. A picture or a long list isn't something to change here. */
export async function readTexts({
  files,
  driver,
}: AppInGit["git"]): Promise<FileInGit[]> {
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

type Text = { file: string; text: string };
export type NewFiles = {
  /** What the app is made from now and afterwards, without what can't be read here. */
  before: Text[];
  after: Text[];
  /** Those that change. `seen` is as in `SettingsChange`. */
  changes: (Text & { seen: string })[];
};

/** Refuses what the machine would refuse too, before anything has happened. */
export function checkNewFiles(
  { state }: Den,
  { app, git }: AppInGit,
  { before, after }: Pick<NewFiles, "before" | "after">,
): void {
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
}

export type SaveOptions = {
  leavesStopped?: true;
  /**
   * Called when the app has started with them. Until then, the machine may still go back to the ones from
   * before.
   */
  onInstalled?: () => void;
  /** What Git has already is right too, and the app starts with it. Otherwise that's a mistake. */
  maySame?: true;
};

/** Saves files that were checked, and lets the app take them over. */
export function saveNewFiles(
  { operations }: Den,
  { app, driver, git }: AppInGit,
  { before, after, changes }: NewFiles,
  /** For people and for the history of Git. */
  words: Pick<Operation, "title" | "action">,
  { leavesStopped, onInstalled, maySame }: SaveOptions = {},
): Operation {
  const start = (run: (progress: Progress) => Promise<void>) =>
    operations.start(
      {
        ...words,
        target: { kind: "app", id: app.id, name: app.name },
        timeoutMs,
      },
      async (progress) => {
        await run(progress);
        onInstalled?.();
      },
    );
  const files = changes.filter(({ text, seen }) => contentId(text) !== seen);
  if (files.length === 0) {
    if (!maySame) {
      throw new Problem("Git has exactly these settings already.", 409);
    }
    // They were saved, and the app didn't get to start with them.
    const action = git.undeployed ? "update" : "restart";
    return start((progress) => driver.changeApp(app.id, action, progress));
  }
  const images = changedImages(
    after.filter(isCompose),
    before.filter(isCompose),
  );
  /** Known once Git has the settings. */
  let id = "";
  const install = (progress: Progress): NewVersion => ({
    ...(leavesStopped && { leavesStopped }),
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
  return start((progress) =>
    driver.changeApp(app.id, "update", progress, install(progress)),
  );
}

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
