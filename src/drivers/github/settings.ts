import { setTimeout as sleep } from "node:timers/promises";
import { contentId } from "../../core/content-id.ts";
import {
  changedInGit,
  type FileInGit,
  Problem,
  type Progress,
  type SettingsChange,
} from "../../core/drivers.ts";
import type { Accepted, Proposal } from "./accepted.ts";
import { type Client, RequestError, requestProblem } from "./api.ts";
import { imagesIn, takeImagesBack } from "../../config/compose-images.ts";

/** Longer files aren't written by people. */
const mostBytes = 200_000;
/** After this long, a request that never got an answer won't be carried out anymore. */
const longestDelay = 10 * 60_000;
/** GitHub looks for passwords in what it gets, and calls that a rule too. */
const secretFound = /secret detected|push protection/i;
const rules =
  /protected branch|rule violation|pull request|approving review|status check|signed commit|not permitted to push|not authorized to push/i;

/** Changes files in one repository, and remembers what an app may not run with yet. */
export function settingsFiles(
  client: Client,
  repo: string,
  accepted: Accepted,
  pause: number,
) {
  /** Those that are being saved now. */
  const busy = new Set<string>();
  /** Which commits have which settings, because the same question comes every few seconds. */
  const known = new Set<string>();

  async function read(
    file: string,
    canBeNew = false,
    /** Another commit than the newest one of the branch. */
    commit?: string,
  ): Promise<FileInGit> {
    const { path, branch } = placeOf(file);
    const answer = await client
      .content(path, commit ?? branch)
      .catch((error) => {
        if (error instanceof RequestError && error.status === 404) {
          if (canBeNew) return undefined;
          throw new Problem(
            `Git has no file ${path} on the branch ${branch}, or the GitHub token can't see it.`,
            404,
          );
        }
        throw error;
      });
    if (!answer) return { file, version: "", text: "" };
    const bytes = Buffer.from(answer.content ?? "", "base64");
    if (answer.encoding !== "base64" || bytes.length > mostBytes) {
      throw new Problem(`${path} is too large to change here.`, 409);
    }
    let text: string;
    try {
      // What isn't text would come back damaged, and so would a mark at the start of the file.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }) //
        .decode(bytes);
    } catch {
      throw new Problem(`${path} isn't a text file.`, 409);
    }
    return { file, version: answer.sha, text };
  }

  /** Which of these files Git has with these contents, and the commit that brought the last one. */
  async function findSaved(contents: Record<string, string>) {
    const files: string[] = [];
    for (const [file, content] of Object.entries(contents)) {
      const { path, branch } = placeOf(file);
      const found = await client.content(path, branch).catch((error) => {
        if (error instanceof RequestError && error.status === 404) return;
        throw error;
      });
      if (found?.sha === content) files.push(file);
    }
    if (files.length === 0) return { files, commit: "" };
    const { path, branch } = placeOf(files.at(-1)!);
    const query = new URLSearchParams({ sha: branch, path, per_page: "1" });
    const [commit] = await client.get<{ sha: string }[]>(`/commits?${query}`);
    return { files, commit: commit?.sha ?? "" };
  }

  /** How a commit relates to another one. Undefined when Git doesn't have both anymore. */
  async function compare(own: string, commit: string) {
    const { status } = await client
      .get<{ status?: string }>(`/compare/${own}...${commit}`)
      .catch((error: unknown) => {
        if (error instanceof RequestError && error.status === 404) {
          return { status: undefined };
        }
        throw error;
      });
    return status;
  }

  async function buildsOn(own: string, commit: string): Promise<boolean> {
    const key = `${own} ${commit}`;
    if (known.has(key)) return true;
    const status = await compare(own, commit);
    const isTrue = status === "ahead" || status === "identical";
    if (isTrue) known.add(key);
    return isTrue;
  }

  /** Resolves to the new commit. Git refuses when the file isn't the one that the person saw. */
  async function saveFile(
    { file, seen, text }: SettingsChange["files"][number],
    message: string,
  ): Promise<string> {
    const { path, branch } = placeOf(file);
    for (let tries = 1; ; tries++) {
      try {
        return await client.save(path, { message, branch, sha: seen, text });
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        if (error.isLost) {
          const commit = await waitForCommit({ [file]: contentId(text) });
          if (commit) return commit;
          throw new Problem(
            "GitHub stopped answering, and nobody can tell yet if it has the new settings. Open them again in a few minutes.",
            504,
            { cause: error },
          );
        }
        if (error.isRateLimit || ![403, 409, 422].includes(error.status!)) {
          throw error;
        }
        refuseByRule(error, branch);
        if ((await read(file, seen === "")).version !== seen) {
          throw changedInGit();
        }
        // Somebody else pushed to the same branch at the same moment.
        if (error.status !== 409 || tries === 5) throw error;
        await sleep(pause);
      }
    }
  }

  /** The answer got lost, so the files themselves have to tell. */
  async function waitForCommit(contents: Record<string, string>) {
    for (let tries = 0; tries < 5; tries++) {
      await sleep(pause);
      const found = await findSaved(contents).catch(() => undefined);
      if (found?.commit) return found.commit;
    }
    return undefined;
  }

  /** Finds out whether Git has settings whose saving never got an answer, or was cut off. */
  async function check(proposal: Proposal): Promise<void> {
    const { update, savedAt = 0 } = proposal;
    if (busy.has(update.id)) return;
    const { files, commit } = await findSaved(update.contents ?? {});
    // The app may have started with them meanwhile.
    if (!accepted.get(update.id)) return;
    const isOver = Date.now() - savedAt > longestDelay;
    if (files.length < update.files.length && !isOver) return;
    if (files.length === 0) return accepted.remove(update.id);
    const images = files.length < update.files.length ? {} : update.images;
    accepted.begin({
      ...proposal,
      update: { ...update, commit, files, images },
    });
    accepted.merged(update.id);
  }

  return {
    async read(files: string[]): Promise<FileInGit[]> {
      try {
        return await Promise.all(files.map((file) => read(file)));
      } catch (error) {
        throw requestProblem(error, repo);
      }
    },

    async save(
      { files, message, images, replaces }: SettingsChange,
      progress: Progress,
    ): Promise<string> {
      progress.step("Saving the new settings");
      // All of them first, or one that somebody else has changed would leave the others half done.
      const now = await Promise.all(
        files.map(({ file, seen }) => read(file, seen === "")),
      );
      if (files.some(({ seen }, i) => now[i]!.version !== seen)) {
        throw changedInGit();
      }
      const { path, branch } = placeOf(files[0]!.file);
      const id = `${repo}#settings-${Bun.randomUUIDv7()}`;
      const describe = (count: number, commit = ""): Proposal => {
        const saved = files.slice(0, count);
        return {
          savedAt: Date.now(),
          before: Object.fromEntries(
            saved.map(({ file, seen }) => [file, seen]),
          ),
          update: {
            id,
            commit,
            url: `https://github.com/${repo}/commits/${branch}/${path}`,
            changes: [],
            major: false,
            hasNotes: false,
            settings: true,
            files: saved.map(({ file }) => file),
            // Nobody can tell which file names which. Compose downloads what is missing by itself.
            images: count < files.length ? {} : images,
            contents: Object.fromEntries(
              saved.map(({ file, text }) => [file, contentId(text)]),
            ),
            replaces,
          },
        };
      };
      busy.add(id);
      let count = 0;
      let commit = "";
      try {
        for (const file of files) {
          // Each file is a commit of its own, and the den can end after any of them.
          accepted.begin(describe(count + 1, commit));
          commit = await saveFile(file, message);
          count++;
        }
      } catch (error) {
        const { message: reason, status } = requestProblem(error, repo);
        const isUnclear = status === 504;
        if (count === 0) {
          if (!isUnclear) accepted.remove(id);
          throw error;
        }
        accepted.begin(describe(count, commit));
        accepted.merged(id);
        const names = (some: typeof files) =>
          some.map(({ file }) => placeOf(file).path).join(", ");
        throw new Problem(
          `Git has the new ${names(files.slice(0, count))}, but not ${names(files.slice(count))}. ${reason}`,
          status,
          { cause: error },
        );
      } finally {
        busy.delete(id);
      }
      accepted.begin(describe(count, commit));
      accepted.merged(id);
      return id;
    },

    check,

    /** Changes files of one branch in one commit, so that nobody ever sees only a part of it. */
    async changeFiles(
      files: { file: string; change: (text: string) => string }[],
      message: string,
    ): Promise<void> {
      const { branch } = placeOf(files[0]!.file);
      for (let tries = 1; ; tries++) {
        const onto = await client.head(branch);
        const changed: { path: string; text: string }[] = [];
        for (const { file, change } of files) {
          const { text, version } = await read(file, true, onto);
          const next = change(text);
          if (next === text && version) continue;
          changed.push({ path: placeOf(file).path, text: next });
        }
        if (changed.length === 0) return;
        try {
          const commit = await client.commit(onto, changed, message);
          await client.moveBranch(branch, commit).catch(async (error) => {
            if (!(error instanceof RequestError) || !error.isLost) throw error;
            // Only the branch itself can tell whether it has moved.
            await sleep(pause);
            if ((await client.head(branch)) !== commit) throw error;
          });
          return;
        } catch (error) {
          if (!(error instanceof RequestError) || error.isRateLimit) {
            throw error;
          }
          if ([403, 409, 422].includes(error.status ?? 0)) {
            refuseByRule(error, branch);
          }
          // Somebody else has pushed at the same moment.
          const hasMoved =
            [409, 422].includes(error.status ?? 0) &&
            (await client.head(branch)) !== onto;
          if (!hasMoved || tries === 5) throw error;
          await sleep(pause);
        }
      }
    },

    /** Puts the images from before an update back, in each file that has them. */
    async takeBack(
      files: string[],
      images: NonNullable<Proposal["images"]>,
      message: string,
    ): Promise<void> {
      const changed = [];
      const missing = new Set(images);
      for (const file of files) {
        const { version, text } = await read(file);
        const inFile = imagesIn(text);
        const own = images.filter(({ service }) => service in inFile);
        const left = own.filter(({ service, before }) => {
          // Somebody was faster.
          return inFile[service] !== before;
        });
        for (const one of own) missing.delete(one);
        if (left.length === 0) continue;
        const back = takeImagesBack(text, left);
        if (back === undefined) throw changedSince();
        changed.push({ file, seen: version, text: back });
      }
      if (missing.size > 0) throw changedSince();
      for (const change of changed) await saveFile(change, message);
    },

    /** Ends the wait for settings that Git doesn't have anymore. */
    async checkSaved(proposal: Proposal): Promise<void> {
      const { update, savedAt = 0, before } = proposal;
      const { branch } = placeOf(update.files[0]!);
      const query = new URLSearchParams({ sha: branch, per_page: "1" });
      const [head] = await client
        .get<{ sha: string }[]>(`/commits?${query}`)
        .catch((error: unknown) => {
          // The branch is gone. The app may still get the settings from another one.
          if (error instanceof RequestError && error.status === 404) return [];
          throw error;
        });
      if (!head) return;
      if (!(await buildsOn(update.commit, head.sha))) {
        // Someone has replaced the history, or GitHub still shows the branch as it was before the save.
        if (Date.now() - savedAt > longestDelay) await check(proposal);
        return;
      }
      const images: Record<string, string>[] = [];
      let isTakenBack = true;
      for (const file of update.files) {
        const now = await client
          .content(placeOf(file).path, head.sha)
          .catch((error: unknown) => {
            if (error instanceof RequestError && error.status === 404) return;
            throw error;
          });
        if ((now?.sha ?? "") !== before?.[file]) isTakenBack = false;
        const text = Buffer.from(now?.content ?? "", "base64").toString();
        images.push(imagesIn(text));
      }
      // The image can also be in a file of the app that wasn't changed, and then none is named here.
      const hasOtherVersion = Object.entries(update.images).some(
        ([service, image]) => {
          const named = images.flatMap((one) => one[service] ?? []);
          return named.length > 0 && !named.includes(image);
        },
      );
      if (isTakenBack || hasOtherVersion) accepted.remove(update.id);
    },

    /** Throws when GitHub doesn't tell. */
    async findIn(
      id: string,
      commit: string,
    ): Promise<"exact" | "older" | undefined> {
      const own = accepted.get(id)?.update.commit;
      if (!own || !/^[0-9a-f]{7,}$/.test(commit)) return undefined;
      if (own.startsWith(commit)) return "exact";
      // Another commit may have followed at once. GitHub knows whether it builds on this one.
      for (let tries = 1; ; tries++) {
        try {
          return (await buildsOn(own, commit)) ? "older" : undefined;
        } catch (error) {
          const isLost = error instanceof RequestError && error.isLost;
          if (!isLost || tries === 5) throw requestProblem(error, repo);
          await sleep(pause);
        }
      }
    },

    /** Whether a commit is from before these settings. Throws when GitHub doesn't tell. */
    async isBefore(id: string, commit: string): Promise<boolean> {
      const own = accepted.get(id)?.update.commit;
      if (!own || !/^[0-9a-f]{7,}$/.test(commit)) return false;
      return (await compare(own, commit)) === "behind";
    },
  };
}

/** Whether a rule of the repository has refused this, and not the rights of the token. */
export const isByRule = ({ message }: RequestError): boolean =>
  secretFound.test(message) || rules.test(message);

/** Throws when it's a rule of the repository that has refused this. */
export function refuseByRule(error: RequestError, branch: string): void {
  if (secretFound.test(error.message)) {
    throw new Problem(
      "GitHub found a password or key in the new settings and refused them. Keep it in the secrets of the app and write only its name here, such as ${NAME}.",
      409,
      { cause: error },
    );
  }
  if (rules.test(error.message)) {
    throw new Problem(
      `The rules of the repository don't let SnakeDen change the branch ${branch}. Allow it on GitHub for the owner of the token, or change the file there.`,
      409,
      { cause: error },
    );
  }
}

const changedSince = () =>
  new Problem("Somebody has changed the same lines in Git since then.", 409);

function placeOf(file: string): { branch: string; path: string } {
  // A branch can't have a colon in its name.
  const [, branch = "", path = ""] = /@([^:]*):(.*)$/s.exec(file) ?? [];
  return { branch, path };
}
