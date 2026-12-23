import type { Database } from "bun:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type BuiltVersion,
  gitFile,
  Problem,
  type Progress,
  type ProposedUpdate,
  type Report,
  type UpdatesDriver,
} from "../../core/drivers.ts";
import { aboutTokenEnd } from "../../config/token-end.ts";
import type { Alert } from "../../core/types.ts";
import { logError } from "../../core/log.ts";
import { githubHosts } from "../../config/github-token.ts";
import { readImage } from "../../config/image.ts";
import { Accepted, type Proposal } from "./accepted.ts";
import {
  type Comparison,
  connect,
  type Pull,
  type PullDetails,
  RequestError,
  requestProblem,
  silence,
} from "./api.ts";
import { findObjection } from "./checks.ts";
import { githubDetails, machinesTokenProblem, purpose } from "./connection.ts";
import { configFolders } from "./folders.ts";
import { releaseNotes } from "./notes.ts";
import { isByRule, settingsFiles } from "./settings.ts";
import {
  type ImageChange,
  imageChanges,
  imagesIn,
  otherChanges,
  putImages,
} from "./versions.ts";

export type GithubOptions = {
  /** "owner/name" */
  repo: string;
  token: string;
  /** The one that every machine gets. The den only looks when it ends. */
  machinesToken?: string;
  /** The account that proposes new versions. Proposals of anyone else are ignored. */
  bot: string;
  database: Database;
  /** Only tests change them. */
  api?: string;
  git?: string;
  /** Gives the machines another token when GitHub doesn't accept the old one anymore. */
  onNewMachinesToken?: (token: string) => void;
};

const newTokenTodo = "Then replace it under Connections in Settings.";
const tokenInterval = 12 * 60 * 60_000;
const readInterval = 5 * 60_000;
/** Something that isn't finished yet, such as a check, is worth another look sooner. */
const waitingInterval = 2 * 60_000;
const longestWait = 5 * 60_000;
/** GitHub can show a file as it was for a moment after a merge. */
const settlingTime = 10 * 60_000;
/** A version changes one line in one or two files. Anything longer isn't one. */
const mostFiles = 10;

/** What a pull request changes. */
type Content = {
  files: string[];
  changes: ImageChange[];
  /** It changes versions of images and nothing else. */
  isPure: boolean;
  committedAt?: string;
};

/** The version that a person agreed to. */
type Seen = Pick<ProposedUpdate, "id" | "commit" | "files">;

const contentKey = ({ head, base }: Pull) => `${head.sha} ${base.ref}`;

const newerVersion = () =>
  new Problem(
    "This version has changed since you looked at it. Look at it and update again.",
    409,
  );

export function githubDriver(
  options: GithubOptions,
  /** How long to wait between two tries of the same thing. Only tests change this and the next one. */
  pause = 2000,
  readEvery = readInterval,
): UpdatesDriver {
  const { repo, bot, api = "https://api.github.com" } = options;
  const client = connect(api, repo, options.token);
  const forMachines = options.machinesToken
    ? connect(api, repo, options.machinesToken)
    : undefined;
  let askedAt = -Infinity;
  const accepted = new Accepted(options.database);
  const settings = settingsFiles(client, repo, accepted, pause);
  const folders = configFolders(client, repo, pause);
  /** By id. */
  let proposals = new Map<string, Proposal>();
  /** By commit and target branch. Good enough to show, but a merge reads them again. */
  let contents = new Map<string, Content>();
  /** A look at GitHub that began before the end of a merge must not bring back what was merged. */
  const done = new Set<string>();
  let report: Report = () => {};
  let pausing = new AbortController();
  let isDue = false;
  let hasRead = false;
  function readSoon() {
    isDue = true;
    pausing.abort();
  }

  const botName =
    bot.toLowerCase() === "renovate[bot]" ? "Renovate" : "the bot";
  /** The folder of the app, which is the best name that is known here. */
  const appOf = ({ files }: Pick<ProposedUpdate, "files">) =>
    files[0]?.split("/").at(-2) ?? "an app";
  const idOf = (number: number) => `${repo}#${number}`;
  const numberOf = (id: string) => Number(id.slice(repo.length + 1));
  /** No pull request belongs to them. */
  const isBuilt = (id: string) => id.startsWith(`${repo}#built-`);
  let offers: BuiltVersion[] = [];
  /** Those that are just being written into Git, so nobody has to find out how that went. */
  const writing = new Set<string>();
  /** By id. */
  const built = () =>
    new Map(
      offers.map((version) => {
        const proposal = describeBuilt(version);
        return [proposal.update.id, proposal];
      }),
    );

  const isFromBot = ({ user, head, base }: Pull) =>
    user?.login.toLowerCase() === bot.toLowerCase() &&
    // A copy of the repository belongs to someone else. Its own name can be newer than `repo`.
    head.repo?.full_name === base.repo.full_name;

  /** What is wrong with the token of the machines, and since when. */
  let machinesTrouble: { problem: string; since: string } | undefined;
  /** Twice a day is enough while it works, because nothing else is asked with it here. */
  async function lookAtMachinesToken(isDue = false) {
    const isFresh = performance.now() - askedAt < tokenInterval;
    if (!forMachines || (isFresh && !machinesTrouble && !isDue)) return;
    askedAt = performance.now();
    let problem: string | undefined;
    try {
      await forMachines.get("");
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      // It says nothing about the token.
      if (error.isLost || error.isRateLimit) {
        askedAt = -Infinity;
        return;
      }
      problem = machinesTokenProblem(error.status, repo);
    }
    const { since = new Date().toISOString() } = machinesTrouble ?? {};
    machinesTrouble = problem ? { problem, since } : undefined;
  }
  /** New tokens that a restart would lose. */
  const unsaved = new Map<string, string>();
  /** Only when the den itself gets through. Otherwise that says more. */
  function connected() {
    const names = [...unsaved.keys()].join(" and ");
    const problem =
      machinesTrouble?.problem ??
      (names && `${names} ${unsaved.size > 1 ? "aren't" : "isn't"} saved yet.`);
    return {
      ...{ state: "connected" as const, ...tokens() },
      ...(problem && { problem }),
    };
  }

  function tokenEnds() {
    const ends = [
      ["GITHUB_TOKEN", client.tokenEnd()],
      ["GITHUB_MACHINES_TOKEN", forMachines?.tokenEnd()],
    ] as const;
    return ends.flatMap(([name, endsAt]) => (endsAt ? { name, endsAt } : []));
  }
  const tokens = () => {
    const ends = tokenEnds();
    return ends.length > 0 ? { tokens: ends } : {};
  };
  /** In the time before a token ends, somebody has to make a new one. */
  function tokenAlerts(): Alert[] {
    const trouble: Alert[] = machinesTrouble
      ? [
          {
            ...{ id: "github/machines", source: "github", level: "warning" },
            title: "The machines can't read GitHub",
            text: machinesTrouble.problem,
            since: machinesTrouble.since,
          },
        ]
      : [];
    const ends = tokenEnds().flatMap((one) => {
      const found = aboutTokenEnd(one, newTokenTodo, new Date());
      if (!found) return [];
      return { ...found, id: `github/token/${one.name}`, source: "github" };
    });
    return [...trouble, ...ends];
  }

  async function read() {
    const pulls: Pull[] = [];
    for (let page = 1; ; page++) {
      const more = await client.get<Pull[]>(
        `/pulls?state=open&per_page=100&page=${page}`,
      );
      pulls.push(...more);
      if (more.length < 100) break;
    }
    const found = new Map<string, Proposal>();
    const known = contents;
    contents = new Map();
    for (const pull of pulls.filter(isFromBot)) {
      const content = known.get(contentKey(pull));
      if (content) contents.set(contentKey(pull), content);
      const details = await readPull(pull.number);
      // It may have been merged or changed hands since the list.
      if (details.state !== "open") continue;
      const proposal = await describe(details);
      if (proposal) found.set(proposal.update.id, proposal);
    }
    for (const id of done) found.delete(id);
    tellNew(found);
    proposals = found;
    await checkAccepted();
  }

  /** What was there at the first look isn't new. */
  function tellNew(found: Map<string, Proposal>) {
    const isFirst = !hasRead;
    hasRead = true;
    if (isFirst) return;
    const events = [...found.values()].flatMap(({ update }) => {
      if (proposals.has(update.id)) return [];
      const versions = [...new Set(update.changes.map(({ to }) => to))];
      return { text: `Found ${appOf(update)} ${versions.join(", ")}` };
    });
    if (events.length > 0) report({ events });
  }

  /** Waits a moment for GitHub to work out whether it can be merged. The first request starts that. */
  async function readPull(number: number): Promise<PullDetails> {
    for (let tries = 1; ; tries++) {
      const pull = await client.get<PullDetails>(`/pulls/${number}`);
      const isKnown = pull.mergeable !== null || pull.state !== "open";
      if (isKnown || tries === 4) return pull;
      await sleep(pause);
    }
  }

  /** Undefined when it isn't about the version of an image. */
  async function describe(
    pull: PullDetails,
    content = readContent(pull),
  ): Promise<Proposal | undefined> {
    const { files, changes, isPure, committedAt } = await content;
    if (changes.length === 0) return undefined;
    const objection = isPure
      ? await findObjection(client, pull, botName, committedAt)
      : { problem: "It changes more than versions, so look at it first." };
    const notes = releaseNotes(pull.body);
    const images = Object.fromEntries(
      changes.map(({ service, image }) => [service, image]),
    );
    return {
      notes,
      images: changes.map(({ service, before, image }) => ({
        ...{ service, before, image },
      })),
      update: {
        id: idOf(pull.number),
        commit: pull.head.sha,
        url: pull.html_url,
        changes: changes.map(({ service, from, to }) => ({
          service,
          from,
          to,
        })),
        major: changes.some(({ major }) => major),
        hasNotes: notes !== undefined,
        files,
        images,
        ...(accepted.hasFailed({ files, images }) && { failedBefore: true }),
        ...objection,
      },
    };
  }

  function describeBuilt(version: BuiltVersion): Proposal {
    const { app, file, url, commit, major, images } = version;
    const files = [file];
    const wanted = Object.fromEntries(
      images.map(({ service, image }) => [service, image]),
    );
    const hash = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([files, wanted]))
      .digest("hex");
    return {
      ...{ images, app },
      update: {
        id: `${repo}#built-${hash.slice(0, 16)}`,
        ...{ commit, url, major, files, images: wanted },
        changes: images.map(({ service, before, image }) => ({
          service,
          from: readImage(before).tag ?? "",
          to: readImage(image).tag ?? "",
        })),
        hasNotes: false,
        ...(accepted.hasFailed({ files, images: wanted }) && {
          failedBefore: true,
        }),
      },
    };
  }

  async function readContent(pull: Pull, again = false): Promise<Content> {
    const { head, base } = pull;
    const known = contents.get(contentKey(pull));
    if (known && !again) return known;
    const comparison = await client.get<Comparison>(
      `/compare/${encodeURIComponent(base.ref)}...${head.sha}`,
    );
    const changed = comparison.files ?? [];
    const changes: ImageChange[] = [];
    let isPure = changed.length <= mostFiles;
    for (const { filename, status } of changed.slice(0, mostFiles)) {
      if (status !== "modified" || !/\.ya?ml$/.test(filename)) {
        isPure = false;
        continue;
      }
      const before = await client.file(
        filename,
        comparison.merge_base_commit.sha,
      );
      const after = await client.file(filename, head.sha);
      const found = imageChanges(before, after);
      if (!found) isPure = false;
      changes.push(...(found ?? otherChanges(before, after)));
    }
    const content = {
      files: changed.map(({ filename }) => gitFile(repo, base.ref, filename)),
      changes,
      isPure,
      committedAt: comparison.commits.find(({ sha }) => sha === head.sha)
        ?.commit.committer?.date,
    };
    contents.set(contentKey(pull), content);
    return content;
  }

  /** Finds out how the versions are doing that were accepted, also by a den that ended in the middle. */
  async function checkAccepted() {
    for (const proposal of accepted.all()) {
      const { update, mergedAt } = proposal;
      const { id, commit } = update;
      if (!id.startsWith(`${repo}#`)) continue;
      if (update.settings) {
        if (mergedAt === null) await settings.check(proposal);
        else await settings.checkSaved(proposal);
        continue;
      }
      if (writing.has(id)) continue;
      if (mergedAt === null && isBuilt(id)) {
        // The den ended before it knew whether Git has it.
        if (await isInGit(update)) accepted.merged(id);
        else accepted.remove(id);
      } else if (mergedAt === null) {
        const { head, merged, state } = await readPull(numberOf(id));
        // While it's open, a merge whose answer got lost can still come.
        if (head.sha !== commit) accepted.remove(id);
        else if (merged) accepted.merged(id);
        else if (state === "closed") accepted.remove(id);
      } else if (Date.now() - mergedAt > settlingTime) {
        // Someone may have put another version into Git since then.
        if (!(await isInGit(update))) accepted.remove(id);
      }
    }
  }

  /** Without an answer from GitHub, the app is started with whatever Git has. */
  async function checkTakenBack(proposal: Proposal) {
    await settings.checkSaved(proposal).catch((error: unknown) => {
      if (!(error instanceof RequestError)) throw error;
    });
    if (accepted.get(proposal.update.id)) return;
    reportUpdates();
    throw new Problem("Git doesn't have these settings anymore.", 409);
  }

  /** The app still runs what it ran before the older one, so that is what to go back to. */
  function carryBefore(id: string, olderId: string) {
    const { images, mergedAt, ...newest } = accepted.get(id)!;
    const older = accepted.get(olderId);
    if (!images || !older?.images) return;
    const next = images.map((one) => {
      const same = older.images!.find(({ service }) => service === one.service);
      return same?.image === one.before ? { ...one, before: same.before } : one;
    });
    // Parts of the older one that the newer one leaves alone never ran either.
    const isInSameFiles = older.update.files.every((file) =>
      newest.update.files.includes(file),
    );
    const others = older.images.filter(
      ({ service }) => !images.some((one) => one.service === service),
    );
    if (isInSameFiles) next.push(...others);
    if (Bun.deepEquals(next, images)) return;
    accepted.begin({ ...newest, images: next });
    if (mergedAt !== null) accepted.merged(id);
  }

  /** A version that never ran can't come anymore when another one has taken its place in Git. */
  function forgetOlder(id: string) {
    const newest = accepted.get(id)?.update;
    if (!newest) return;
    for (const { update } of accepted.all()) {
      const isReplaced =
        update.files.some((file) => newest.files.includes(file)) &&
        ((update.settings && newest.settings) ||
          Object.keys(update.images).some(
            (service) => service in newest.images,
          ));
      if (update.id === id || !isReplaced) continue;
      carryBefore(id, update.id);
      accepted.remove(update.id);
    }
  }

  async function isInGit({ files, images }: Proposal["update"]) {
    const found: Record<string, string> = {};
    for (const file of files) {
      const [, branch = "", path = ""] = /@([^:]*):(.*)$/s.exec(file) ?? [];
      const text = await client.file(path, branch).catch((error: unknown) => {
        if (error instanceof RequestError && error.status === 404) return "";
        throw error;
      });
      Object.assign(found, imagesIn(text));
    }
    return Object.entries(images).every(
      ([service, image]) => found[service] === image,
    );
  }

  /** Everything that waits, with what is in Git already but not running yet. */
  function current(): Map<string, Proposal> {
    const all = new Map([...proposals, ...built()]);
    for (const { update, notes, mergedAt } of accepted.all()) {
      if (mergedAt === null || !update.id.startsWith(`${repo}#`)) continue;
      const { problem: _, waiting: __, ...rest } = update;
      all.set(update.id, { notes, update: { ...rest, accepted: true } });
    }
    return all;
  }

  const reportUpdates = () =>
    report({ updates: [...current().values()].map(({ update }) => update) });

  /** A version that a machine has built. Its image is there, and Git gets its name. */
  async function write({ id, commit }: Seen, progress: Progress) {
    const proposal = built().get(id);
    if (!proposal || proposal.update.commit !== commit) throw newerVersion();
    const { update, images = [], app = "an app" } = proposal;
    progress.step("Accepting the new version");
    writing.add(id);
    accepted.begin(proposal);
    try {
      const change = (text: string) => {
        const next = putImages(text, images);
        if (next !== undefined) return next;
        throw new Problem(
          "Git names another version by now. Look at it and update again.",
          409,
        );
      };
      const versions = update.changes.map(({ to }) => to);
      await settings.changeFiles(
        update.files.map((file) => ({ file, change })),
        `Update ${app} to ${[...new Set(versions)].join(", ")}`.replace(
          /\s+/g,
          " ",
        ),
      );
    } catch (error) {
      // Without an answer, the file itself tells at the next look.
      const isLost = error instanceof RequestError && error.isLost;
      if (!isLost) accepted.remove(id);
      throw error;
    } finally {
      writing.delete(id);
    }
    accepted.merged(id);
  }

  /** Resolves when the version is in Git for sure. */
  async function merge({ id, commit, files }: Seen, progress: Progress) {
    const number = numberOf(id);
    // Settings that someone started the app with in the meantime.
    if (Number.isNaN(number)) throw newerVersion();
    for (let tries = 1; ; tries++) {
      if (tries === 1) progress.step("Checking the new version");
      const pull = await readPull(number);
      if (pull.head.sha !== commit) throw newerVersion();
      if (pull.merged) {
        const known = accepted.get(id) ?? proposals.get(id);
        if (!known) throw newerVersion();
        accepted.begin(known);
        accepted.merged(id);
        return;
      }
      if (pull.state !== "open" || !isFromBot(pull)) {
        throw new Problem(
          "This version isn't proposed anymore. Look for a newer one.",
          409,
        );
      }
      // When someone takes a commit back from the target branch, the same commit here changes more.
      const proposal = await describe(pull, readContent(pull, true));
      const shown = proposals.get(id)?.update.images;
      // With another target branch, the same commit would end up somewhere else.
      if (
        !proposal ||
        String(proposal.update.files) !== String(files) ||
        (shown && !Bun.deepEquals(proposal.update.images, shown))
      ) {
        throw newerVersion();
      }
      const { problem } = proposal.update;
      if (problem) throw new Problem(problem, 409);
      const { allow_squash_merge, allow_merge_commit } = await client.get<{
        allow_squash_merge?: boolean;
        allow_merge_commit?: boolean;
      }>("");
      if (tries === 1) progress.step("Accepting the new version");
      accepted.begin(proposal);
      try {
        await client.put(`/pulls/${number}/merge`, {
          // GitHub refuses when the branch has moved on since the check above.
          sha: commit,
          merge_method:
            allow_squash_merge !== false
              ? "squash"
              : allow_merge_commit !== false
                ? "merge"
                : "rebase",
        });
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        if (error.isLost) {
          if (await wasMerged(number)) return accepted.merged(id);
          throw new Problem(
            "GitHub stopped answering. Check the result before you try again.",
            504,
            { cause: error },
          );
        }
        accepted.remove(id);
        if (error.status === 409) throw newerVersion();
        // Another version was accepted a moment ago. GitHub has to look at this one again.
        const isBusy = error.status === 405 && /modified/i.test(error.message);
        if (!isBusy || tries === 5) throw error;
        await sleep(pause);
        continue;
      }
      accepted.merged(id);
      return;
    }
  }

  /** The answer to a merge got lost, so the pull request itself has to tell. */
  async function wasMerged(number: number): Promise<boolean> {
    for (let tries = 0; tries < 5; tries++) {
      await sleep(pause);
      const pull = await readPull(number).catch(() => undefined);
      if (pull?.merged) return true;
    }
    return false;
  }

  /**
   * For whatever changes the repository. `message` is that of the commit, and says on the page of the
   * connection what was saved.
   */
  async function saving<T>(
    message: string,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await work();
      report({ events: [{ kind: "saved", text: `Saved "${message}"` }] });
      return result;
    } catch (error) {
      const cause = error instanceof Problem ? error.cause : error;
      const isForbidden =
        cause instanceof RequestError &&
        [403, 404].includes(cause.status ?? 0) &&
        !cause.isRateLimit &&
        // A rule of the repository has refused it, whatever the token may do.
        !isByRule(cause);
      if (isForbidden) {
        const text = "Couldn't save, because the token isn't allowed to";
        report({ events: [{ kind: "refused", text }] });
      }
      throw requestProblem(error, repo);
    }
  }

  return {
    id: "github",
    name: "GitHub",
    purpose,
    details: githubDetails({
      ...{ repo, client, forMachines, unsaved, readSoon },
      hosts: { api, git: options.git ?? githubHosts.git },
      onNewMachinesToken: options.onNewMachinesToken,
      async lookAtMachinesToken() {
        await lookAtMachinesToken(true);
        return machinesTrouble?.problem;
      },
    }),

    async run(send, signal) {
      report = send;
      // A version that was accepted and isn't running must be seen before GitHub answers.
      if (current().size > 0) reportUpdates();
      let wait = 5000;
      while (!signal.aborted) {
        let next = readEvery;
        isDue = false;
        try {
          await read();
          await lookAtMachinesToken();
          if (signal.aborted) return;
          report({
            connection: connected(),
            alerts: tokenAlerts(),
          });
          reportUpdates();
          wait = 5000;
          if ([...proposals.values()].some(({ update }) => update.waiting)) {
            next = Math.min(next, waitingInterval);
          }
        } catch (error) {
          // Both often end on the same day. Whoever replaces one has to know about the other.
          await lookAtMachinesToken(client.isRefused()).catch(() => {});
          if (signal.aborted) return;
          report({
            connection: {
              ...{ state: "failed", ...readProblem(error, repo) },
              ...tokens(),
            },
            alerts: tokenAlerts(),
          });
          next = wait;
          wait = Math.min(wait * 2, longestWait);
          if (error instanceof RequestError && !error.isLost) {
            next = longestWait;
          }
        }
        pausing = new AbortController();
        await sleep(isDue ? 0 : next, undefined, {
          signal: AbortSignal.any([signal, pausing.signal]),
        }).catch(() => {});
      }
    },

    async acceptUpdate(update, progress) {
      const { id, commit } = update;
      const before = accepted.get(id);
      if (before?.mergedAt && before.update.commit === commit) {
        if (before.update.settings) await checkTakenBack(before);
        return;
      }
      try {
        await saving(`Accepted a new version of ${appOf(update)}`, () =>
          isBuilt(id) ? write(update, progress) : merge(update, progress),
        );
        forgetOlder(id);
        done.add(id);
        proposals.delete(id);
      } finally {
        reportUpdates();
        // Others may conflict now.
        readSoon();
      }
    },

    offerBuilt(versions) {
      const isSame = Bun.deepEquals(offers, versions);
      offers = versions;
      if (!isSame) reportUpdates();
    },

    updateArrived(id) {
      try {
        accepted.remove(id);
      } catch (error) {
        // The update did work. The den no longer shows an entry whose app runs it.
        logError("Couldn't forget a version that has arrived", error);
      }
      reportUpdates();
    },

    async takeBackUpdate(id, message) {
      const found = accepted.get(id);
      if (!found?.images || found.update.settings) return;
      accepted.rememberFailure(found.update);
      try {
        const { update, images } = found;
        await saving(message, () =>
          settings.takeBack(update.files, images, message),
        );
        accepted.remove(id);
      } finally {
        reportUpdates();
        readSoon();
      }
    },

    updateNotes: (id) => current().get(id)?.notes,

    readFiles: (files) => settings.read(files),

    changeFiles: (files, message) =>
      saving(message, () => settings.changeFiles(files, message)),

    ...folders,
    addFolder: (folder) =>
      saving(folder.message, () => folders.addFolder(folder)),
    removeFolder: (folder, message, only) =>
      saving(message, () => folders.removeFolder(folder, message, only)),

    async saveSettings(change, progress) {
      try {
        const id = await saving(change.message, () =>
          settings.save(change, progress),
        );
        // The text of the whole file can also name another version.
        forgetOlder(id);
        return id;
      } finally {
        reportUpdates();
        readSoon();
      }
    },

    findSettings: (id, commit) => settings.findIn(id, commit),

    async checkSettings(id, runs) {
      if (!(await settings.isBefore(id, runs))) return;
      const found = accepted.get(id);
      if (!found) return;
      const { update, savedAt, before } = found;
      accepted.begin({
        update: { ...update, replaces: runs },
        savedAt,
        before,
      });
      accepted.merged(id);
      reportUpdates();
    },
  };
}

/** For the regular look at GitHub, which nobody has to repeat by hand. */
/** Why GitHub can't be read. The advice is for when it only doesn't answer. */
function readProblem(
  error: unknown,
  repo: string,
): { problem: string; advice?: string } {
  if (error instanceof RequestError && error.isRateLimit) {
    return {
      problem:
        "GitHub wants fewer requests. SnakeDen asks again in a few minutes.",
    };
  }
  try {
    const { message } = requestProblem(error, repo);
    return message.startsWith(silence.problem) ? silence : { problem: message };
  } catch {
    logError("An answer from GitHub couldn't be understood", error);
    return {
      problem:
        "Couldn't understand the answer of GitHub. Check for an update of SnakeDen.",
    };
  }
}
