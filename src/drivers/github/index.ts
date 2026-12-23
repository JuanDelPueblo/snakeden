import type { Database } from "bun:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type FoundVersion,
  Problem,
  type Progress,
  type ProposedUpdate,
  type Report,
  type UpdatesDriver,
} from "../../core/drivers.ts";
import { aboutTokenEnd } from "../../config/token-end.ts";
import type { Alert } from "../../core/types.ts";
import { logError } from "../../core/log.ts";
import { readImage } from "../../config/image.ts";
import { Accepted, type Proposal } from "./accepted.ts";
import { connect, RequestError, requestProblem, silence } from "./api.ts";
import { configFolders } from "./folders.ts";
import { describeReleases, repoOf } from "./notes.ts";
import { settingsFiles } from "./settings.ts";
import {
  describeStep,
  imagesIn,
  putImages,
} from "../../config/compose-images.ts";

export type GithubOptions = {
  /** "owner/name" */
  repo: string;
  token: string;
  /** The one that every machine gets. The den only looks when it ends. */
  machinesToken?: string;
  database: Database;
  /** Only tests change it. */
  api?: string;
};

const newTokenTodo =
  "Then save it in the settings of the app SnakeDen, under Secrets.";
const tokenInterval = 12 * 60 * 60_000;
const readInterval = 5 * 60_000;
const longestWait = 5 * 60_000;
/** GitHub can show a file as it was for a moment after a change. */
const settlingTime = 10 * 60_000;
/** For release notes that GitHub didn't give, or that nobody had written yet. */
const notesInterval = 60 * 60_000;

/** What the releases of its repos say about a version. */
type About = { notes?: string; url?: string; askedAt: number };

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
  const { repo, api = "https://api.github.com" } = options;
  const client = connect(api, repo, options.token);
  const forMachines =
    options.machinesToken && connect(api, repo, options.machinesToken);
  let askedAt = -Infinity;
  const accepted = new Accepted(options.database);
  const settings = settingsFiles(client, repo, accepted, pause);
  const folders = configFolders(client, repo, pause);
  let report: Report = () => {};
  let pausing = new AbortController();
  let isDue = false;
  function readSoon() {
    isDue = true;
    pausing.abort();
  }

  let offers: FoundVersion[] = [];
  /** By id. */
  const about = new Map<string, About>();
  /** Those that are just being written into Git, so nobody has to find out how that went. */
  const writing = new Set<string>();
  /** By id. */
  const offered = () =>
    new Map(
      offers.map((version) => {
        const proposal = describe(version);
        return [proposal.update.id, proposal];
      }),
    );

  /** Twice a day is enough, because nothing else is asked with it here. */
  async function lookAtMachinesToken() {
    if (!forMachines || performance.now() - askedAt < tokenInterval) return;
    askedAt = performance.now();
    await forMachines.get("").catch((error: unknown) => {
      if (!(error instanceof RequestError)) throw error;
      if (error.isLost) askedAt = -Infinity;
    });
  }

  function tokenEnds() {
    const ends = [
      ["GITHUB_TOKEN", client.tokenEnd()],
      ["GITHUB_MACHINES_TOKEN", forMachines && forMachines.tokenEnd()],
    ] as const;
    return ends.flatMap(([name, endsAt]) => (endsAt ? { name, endsAt } : []));
  }
  const tokens = () => {
    const ends = tokenEnds();
    return ends.length > 0 ? { tokens: ends } : {};
  };
  /** In the time before a token ends, somebody has to make a new one. */
  function tokenAlerts(): Alert[] {
    return tokenEnds().flatMap((one) => {
      const found = aboutTokenEnd(one, newTokenTodo, new Date());
      if (!found) return [];
      return { ...found, id: `github/token/${one.name}`, source: "github" };
    });
  }

  /** The connection counts as good when GitHub shows the repository. */
  async function read() {
    await client.get("");
    await checkAccepted();
  }

  /** They only help a person to decide, so a version doesn't wait for them. */
  async function readNotes(): Promise<void> {
    const now = performance.now();
    /** Several apps can come from the same repo. */
    const releases = new Map<string, ReturnType<typeof client.releases>>();
    const wanted = offers.map((one) => ({
      ...one,
      id: describe(one).update.id,
    }));
    for (const id of about.keys()) {
      if (!wanted.some((one) => one.id === id)) about.delete(id);
    }
    let hasNews = false;
    for (const { id, images } of wanted) {
      const known = about.get(id);
      if (known?.notes || (known && now - known.askedAt < notesInterval)) {
        continue;
      }
      about.set(id, { askedAt: now });
      const found = new Map<string, ReturnType<typeof describeReleases>>();
      for (const change of images) {
        const from = change.source && repoOf(change.source);
        if (!from || found.has(from)) continue;
        const all = releases.get(from) ?? client.releases(from);
        releases.set(from, all);
        // It may be gone, or private.
        const list = await all.catch((error: unknown) => {
          if (error instanceof RequestError) return [];
          throw error;
        });
        const [old, next] = [change.before, change.image].map(
          (image) => readImage(image).tag ?? "",
        );
        found.set(from, describeReleases(list, old!, next!));
      }
      const all = [...found].filter(([, { notes }]) => notes);
      const notes = all
        .map(([from, { notes }]) =>
          all.length > 1 ? `${from}\n\n${notes}` : notes,
        )
        .join("\n\n");
      const [first] = found.values();
      about.set(id, {
        askedAt: now,
        ...(notes && { notes }),
        ...(found.size === 1 && first?.url && { url: first.url }),
      });
      if (notes || first?.url) hasNews = true;
    }
    // Once for all, because each report makes the den look at the files of these apps.
    if (hasNews) reportUpdates();
  }

  let isReadingNotes = false;
  /** Goes on until all versions that came in the meantime have had their turn. */
  async function followNotes(): Promise<void> {
    if (isReadingNotes) return;
    isReadingNotes = true;
    try {
      let seen: FoundVersion[] | undefined;
      while (seen !== offers) {
        seen = offers;
        await readNotes();
      }
    } catch (error) {
      logError("Couldn't read release notes", error);
    } finally {
      isReadingNotes = false;
    }
  }

  function describe({
    app,
    file,
    url,
    major,
    ...rest
  }: FoundVersion): Proposal {
    const files = [file];
    const steps = rest.images.map(({ service, before, image }) => ({
      ...{ service, before, image },
    }));
    const images = Object.fromEntries(
      steps.map(({ service, image }) => [service, image]),
    );
    const hash = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([files, images]))
      .digest("hex");
    const id = `${repo}#new-${hash.slice(0, 16)}`;
    const { notes, url: page } = about.get(id) ?? {};
    return {
      ...{ images: steps, app },
      ...(notes && { notes }),
      update: {
        ...{ id, major, files, images },
        ...(rest.unsure && { unsure: true as const }),
        ...(rest.why && { why: rest.why }),
        ...(rest.highest && { highest: rest.highest }),
        // A version without a commit still needs a name for what was looked at.
        commit: rest.commit ?? hash,
        url: page ?? url,
        changes: rest.images.map((step) => ({
          service: step.service,
          ...describeStep(step),
        })),
        hasNotes: notes !== undefined,
        ...(accepted.hasFailed({ files, images }) && { failedBefore: true }),
      },
    };
  }

  /** Finds out how the versions are doing that were accepted, also by a den that ended in the middle. */
  async function checkAccepted() {
    for (const proposal of accepted.all()) {
      const { update, mergedAt } = proposal;
      const { id } = update;
      if (!id.startsWith(`${repo}#`)) continue;
      if (update.settings) {
        if (mergedAt === null) await settings.check(proposal);
        else await settings.checkSaved(proposal);
        continue;
      }
      if (writing.has(id)) continue;
      if (mergedAt === null) {
        // The den ended before it knew whether Git has it.
        if (await isInGit(update)) accepted.merged(id);
        else accepted.remove(id);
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
    const all = offered();
    for (const { update, notes, mergedAt } of accepted.all()) {
      if (mergedAt === null || !update.id.startsWith(`${repo}#`)) continue;
      all.set(update.id, { notes, update: { ...update, accepted: true } });
    }
    return all;
  }

  const reportUpdates = () =>
    report({ updates: [...current().values()].map(({ update }) => update) });

  /** Resolves when the version is in Git for sure. */
  async function write(
    { id, commit }: Pick<ProposedUpdate, "id" | "commit">,
    progress: Progress,
  ) {
    const proposal = offered().get(id);
    if (!proposal || proposal.update.commit !== commit) throw newerVersion();
    const { update, images = [], app = "an app" } = proposal;
    progress.step("Accepting the new version");
    writing.add(id);
    accepted.begin(proposal);
    try {
      const change = (text: string) => {
        const next = putImages(text, images);
        if (next !== undefined) return next;
        const now = imagesIn(text);
        const isSame = images.every(
          ({ service, before }) => now[service] === before,
        );
        throw new Problem(
          isSame
            ? `SnakeDen can't change the version in compose.yaml. Write ${images.map(({ image }) => image).join(" and ")} there yourself.`
            : "Git names another version by now. Look at it and update again.",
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

  return {
    id: "github",
    name: "Updates",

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
            connection: { state: "connected", ...tokens() },
            alerts: tokenAlerts(),
          });
          reportUpdates();
          wait = 5000;
          void followNotes();
        } catch (error) {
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
        await write(update, progress);
        forgetOlder(id);
      } catch (error) {
        throw requestProblem(error, repo);
      } finally {
        reportUpdates();
      }
    },

    offerVersions(versions) {
      if (Bun.deepEquals(offers, versions)) return;
      offers = versions;
      reportUpdates();
      void followNotes();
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
      accepted.rememberFailure(found.update.files, found.images);
      try {
        const { update, images } = found;
        await settings.takeBack(update.files, images, message);
        accepted.remove(id);
      } catch (error) {
        throw requestProblem(error, repo);
      } finally {
        reportUpdates();
        readSoon();
      }
    },

    updateNotes: (id) => current().get(id)?.notes,

    readFiles: (files) => settings.read(files),

    async changeFiles(files, message) {
      try {
        await settings.changeFiles(files, message);
      } catch (error) {
        throw requestProblem(error, repo);
      }
    },

    ...folders,

    async saveSettings(change, progress) {
      try {
        const id = await settings.save(change, progress);
        // The text of the whole file can also name another version.
        forgetOlder(id);
        return id;
      } catch (error) {
        throw requestProblem(error, repo);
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
