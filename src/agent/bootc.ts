import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import { LastLook } from "./last-look.ts";
import type { UpdatesReport } from "./protocol.ts";
import {
  dateOf,
  hasDigest,
  inspectImage,
  isDated,
  listVersions,
  type Published,
  repositoryOf,
} from "./registry.ts";
import { run as runProgram, type Run } from "./run.ts";
import { flag, object, oneOf, optional, text } from "./shape.ts";
import { shorten } from "./store.ts";
import { AgentProblem, type Step, type SystemUpdater } from "./system.ts";
import { compareVersions, describeVersion } from "../core/system-version.ts";

const minute = 60_000;
/** A whole system over a slow line. */
const longestDownloadMs = 6 * 60 * minute;
const quickMs = 2 * minute;
/** A whole system unpacked, with room for what the machine writes meanwhile. */
const neededBytes = 5e9;
/** Everything else on the machine comes first. */
const calmly = ["nice", "-n", "19", "ionice", "-c", "3"];
/** The image writes a digest here once the version has been healthy on this machine. */
const healthyPath = "var/lib/snakeden/healthy-versions";
const mostVersions = 60;

const image = object({
  image: object({ image: text(500) }),
  version: optional(text(300)),
  /** When it was built. */
  timestamp: optional(text(100)),
  imageDigest: text(200, /^[a-z0-9]+:[0-9a-f]{32,}$/),
});
type Image = ReturnType<typeof image>;
const entry = object({
  /** Missing when the system doesn't come from an image, or isn't only that image anymore. */
  image: optional(image),
  cachedUpdate: optional(image),
  /** Whether somebody has added packages to the system by hand. */
  incompatible: optional(flag),
  /** Downloaded, but the next restart doesn't use it. */
  downloadOnly: optional(flag),
});
const parseHost = object({
  apiVersion: oneOf("org.containers.bootc/v1", "org.containers.bootc/v1alpha1"),
  spec: object({
    image: optional(
      object({ image: text(500), signature: optional((value) => value) }),
    ),
  }),
  status: object({
    booted: optional(entry),
    /** Runs after the next restart. */
    staged: optional(entry),
    rollback: optional(entry),
    rollbackQueued: optional(flag),
  }),
});
type Host = ReturnType<typeof parseHost>;

/** What `bootc status` says. */
async function readHost(run: Run): Promise<Host> {
  const command = ["bootc", "status", "--json", "--format-version=1"];
  const { code, out, error } = await run(command, { timeoutMs: quickMs });
  if (code !== 0) throw new Error(`bootc status failed: ${error}`);
  return parseHost(JSON.parse(out));
}

type Offered = { image: string; digest: string; version?: string } & Pick<
  Published,
  "builtAt" | "securityAt"
>;

export type BootcOptions = {
  run?: Run;
  look?: LastLook;
  /** Where the files of the system are. */
  root?: string;
  /** What is free on the disk of the system. */
  freeBytes?: () => Promise<number>;
  now?: () => Date;
};

/** The system is one image, and `bootc` updates it. Docker and all other programs are part of it. */
export function bootcUpdater(options: BootcOptions = {}): SystemUpdater {
  const { run = runProgram, look = new LastLook(), root = "/" } = options;
  const { now = () => new Date() } = options;
  const {
    freeBytes = async () => {
      const { bavail, bsize } = await statfs(join(root, "sysroot"));
      return bavail * bsize;
    },
  } = options;

  /** Where updates come from, also while the machine stays with an older version. */
  function sourceOf({ spec }: Host): string | undefined {
    const image = spec.image?.image;
    return image && (pauseOf(image)?.image ?? image);
  }

  /** Undefined too when somebody has chosen another image by hand since then. */
  function pauseOf(image: string | undefined) {
    const pause = look.pause();
    if (!pause || !image) return undefined;
    const isSame =
      image === pause.image ||
      (hasDigest(image) && repositoryOf(image) === repositoryOf(pause.image));
    return isSame ? pause : undefined;
  }

  /** Asks where the image comes from, and gives back why that failed. */
  async function refresh(): Promise<string | undefined> {
    const host = await readHost(run);
    const source = sourceOf(host);
    const before = look.read();
    const triedAt = now().toISOString();
    let problem: string | undefined;
    let offered: Offered | undefined;
    if (!source) problem = withoutSource(host);
    else {
      try {
        offered = await ask(host, source);
      } catch (error) {
        if (!(error instanceof AgentProblem)) console.error(error);
        problem =
          error instanceof AgentProblem
            ? error.message
            : 'Looking for updates failed or took too long. Run "sudo bootc upgrade --check" on this machine to see why.';
      }
    }
    if (problem) {
      const isRefused = problem === unsigned;
      look.write({ ...before, triedAt, problem, isRefused });
      return problem;
    }
    const versions = await listVersions(run, repositoryOf(source!)).catch(
      (error: unknown) => {
        // Not every place knows such versions, and updates work without.
        console.error("Couldn't list the versions of the system:", error);
        return before.versions ?? [];
      },
    );
    const { waitingSince } = before;
    look.write({
      ...{ checkedAt: triedAt, triedAt },
      ...(offered && {
        ...{ offered, waitingSince: waitingSince ?? triedAt },
        ...(before.downloaded && { downloaded: before.downloaded }),
        ...(before.downloadProblem && {
          downloadProblem: before.downloadProblem,
        }),
      }),
      versions: versions.slice(0, mostVersions),
    });
    return undefined;
  }

  async function ask(host: Host, source: string): Promise<Offered | undefined> {
    const spec = host.spec.image!.image;
    const { booted } = host.status;
    // For bootc, a version that somebody has chosen exactly never has an update.
    if (hasDigest(spec) && spec !== source) {
      const { zfs: _, ...found } = await inspectImage(run, source).catch(
        (error: unknown) => {
          throw new AgentProblem(
            problemOf(String(error), "Looking for updates failed."),
          );
        },
      );
      return found.digest === booted?.image?.imageDigest
        ? undefined
        : { image: source, ...found };
    }
    const answer = await run(["bootc", "upgrade", "--check"], {
      timeoutMs: quickMs,
    });
    if (answer.code !== 0) {
      throw new AgentProblem(
        problemOf(answer.error, "Looking for updates failed."),
      );
    }
    const offered = parseCheck(answer.out, source);
    if (!offered) return undefined;
    const exact = `${repositoryOf(source)}@${offered.digest}`;
    const { builtAt, securityAt, version } = await inspectImage(
      run,
      exact,
    ).catch((error: unknown): Partial<Published> => {
      // Only its date and what it's good for are missing then.
      console.error("Couldn't read about the new version:", error);
      return {};
    });
    return {
      ...offered,
      ...(version && { version: shorten(version, 200) }),
      ...(builtAt && { builtAt }),
      ...(securityAt && { securityAt }),
    };
  }

  /** The image that an update would bring, unless it runs or is prepared already. */
  function waiting(host: Host): Offered | undefined {
    const { booted, staged } = host.status;
    const last = look.read();
    // Before the first look, something else on the machine may have looked.
    const cached = last.checkedAt ? undefined : booted?.cachedUpdate;
    const offered =
      last.offered ??
      (staged?.downloadOnly ? toOffered(staged.image) : undefined) ??
      toOffered(cached);
    const here = [
      booted?.image,
      staged?.downloadOnly ? undefined : staged?.image,
    ];
    return offered &&
      // Somebody may have switched to another image since the last look.
      offered.image === sourceOf(host) &&
      here.every((one) => one?.imageDigest !== offered.digest)
      ? offered
      : undefined;
  }

  const isDownloaded = ({ status: { staged } }: Host, { digest }: Offered) =>
    staged?.downloadOnly === true && staged.image?.imageDigest === digest;

  /** Whether the machine has tried this version and went back from it by itself. */
  function hasFailed({ status }: Host, { digest }: Offered): boolean {
    if (status.rollback?.image?.imageDigest !== digest) return false;
    try {
      const healthy = readFileSync(join(root, healthyPath), "utf8");
      return !healthy.split("\n").includes(digest);
    } catch {
      // Without that list, nobody knows.
      return false;
    }
  }

  /** What `seen` names, after another look at the place where it comes from. */
  async function find(seen: string, step: Step) {
    step("Looking for updates");
    const problem = await refresh();
    if (problem) throw new AgentProblem(problem);
    const host = await readHost(run);
    const offered = waiting(host);
    if (!offered) {
      throw new AgentProblem("This update isn't waiting anymore.");
    }
    if (idOf(offered.digest) !== seen) {
      throw new AgentProblem(
        "There is another update by now. Look at it and try again.",
      );
    }
    return { host, offered };
  }

  async function checkSpace(): Promise<void> {
    const free = await freeBytes();
    if (free >= neededBytes) return;
    throw new AgentProblem(
      `Downloading a version of the system needs ${neededBytes / 1e9} GB of free space, and this machine has ${(free / 1e9).toFixed(1)} GB. Free up some space, and try again.`,
    );
  }

  /** Changes what starts next, and says what does then. */
  async function change(command: string[], what: string): Promise<Host> {
    const { code, error } = await run(command, {
      timeoutMs: longestDownloadMs,
    });
    if (code !== 0) throw new AgentProblem(problemOf(error, what));
    return await readHost(run);
  }

  /** The version of the system before must still be able to open all pools. */
  async function checkPools(zfs: string | undefined, version: string) {
    const known = featuresOf(zfs, join(root, "usr/share/zfs/compatibility.d"));
    if (!known) return;
    const { code, out } = await run(
      ["zpool", "get", "-H", "-o", "name,property,value", "all"],
      { timeoutMs: quickMs },
    );
    if (code !== 0) return;
    const pools = out.split("\n").flatMap((line) => {
      const [pool = "", property = "", value] = line.split("\t");
      const [, feature = ""] = /^feature@(\S+)$/.exec(property) ?? [];
      // One that is only switched on can still be opened.
      return feature && value === "active" && !known.has(feature) ? [pool] : [];
    });
    if (pools.length === 0) return;
    throw new AgentProblem(
      `The version of ${describeVersion(version)} is too old for the pool ${pools[0]}, which uses something that it doesn't know. Choose a newer one.`,
    );
  }

  /** Goes to another image, and keeps asking for its signature if the machine did that before. */
  async function switchImage(host: Host, image: string, what: string) {
    const isChecked = host.spec.image?.signature === "containerPolicy";
    const flags = isChecked ? ["--enforce-container-sigpolicy"] : [];
    return await change(["bootc", "switch", "--quiet", ...flags, image], what);
  }

  async function download(host: Host, step: Step, signal?: AbortSignal) {
    if (hasDigest(host.spec.image!.image)) {
      throw new AgentProblem("Resume updates first.");
    }
    await checkSpace();
    step("Downloading the new version");
    const { code, error } = await run(
      [...calmly, "bootc", "upgrade", "--download-only", "--quiet"],
      { timeoutMs: longestDownloadMs, signal },
    );
    if (code !== 0) {
      throw new AgentProblem(
        problemOf(error, "The update couldn't be downloaded."),
      );
    }
    // A newer one may have come out in these seconds. The next look finds that.
    if (!(await readHost(run)).status.staged) {
      throw new AgentProblem("The update couldn't be downloaded. Try again.");
    }
  }

  return {
    triedAt: () => look.read().triedAt,

    async findUpdates(wanted) {
      let host: Host;
      try {
        if (wanted) await refresh();
        host = await readHost(run);
      } catch (error) {
        console.error(error);
        return {
          checkedAt: look.read().checkedAt,
          problem:
            'This machine couldn\'t say what its system is. Run "sudo bootc status" on it to see why.',
        };
      }
      const { checkedAt, problem, isRefused, ...last } = look.read();
      const { booted } = host.status;
      const offered = waiting(host);
      const pause = pauseOf(host.spec.image?.image);
      const builtAt = dateOf(booted?.image?.timestamp);
      const running = booted?.image?.version;
      const versions = (last.versions ?? []).filter(
        (one) =>
          one !== running &&
          // Whoever stays with an old one may also want one in between.
          (pause !== undefined ||
            !running ||
            !isDated(running) ||
            compareVersions(running, one) < 0),
      );
      const isUrgent =
        offered?.securityAt !== undefined &&
        builtAt !== undefined &&
        offered.securityAt > builtAt;
      const report: UpdatesReport = {
        checkedAt,
        problem: host.spec.image ? problem : withoutSource(host),
        ...(isRefused && { isRefused }),
        ...(booted?.image && {
          runs: {
            name: nameOf(booted.image),
            ...(builtAt && { builtAt }),
          },
        }),
        ...(offered && {
          available: {
            id: idOf(offered.digest),
            ...changeTo(booted?.image, offered),
            ...(last.waitingSince && { since: last.waitingSince }),
            ...(isDownloaded(host, offered) && { isDownloaded: true }),
            ...(isUrgent && { isUrgent }),
            ...(hasFailed(host, offered) && { failedBefore: true }),
            ...(last.downloadProblem && { problem: last.downloadProblem }),
          },
        }),
        ...(pause && { pausedAt: pause.at }),
        ...(versions.length > 0 && { versions }),
      };
      return report;
    },

    async lostDownload() {
      const host = await readHost(run);
      const offered = waiting(host);
      return offered &&
        offered.digest === look.read().downloaded &&
        !host.status.staged &&
        !pauseOf(host.spec.image?.image)
        ? idOf(offered.digest)
        : undefined;
    },

    async download(seen, step, signal) {
      const { host, offered } = await find(seen, step);
      if (isDownloaded(host, offered)) return;
      try {
        await download(host, step, signal);
      } catch (error) {
        // Nobody watches at night, so the page says it afterwards.
        if (error instanceof AgentProblem) {
          const downloadProblem = shorten(error.message, 500);
          look.write({ ...look.read(), downloadProblem });
        }
        throw error;
      }
      const { downloadProblem: _, ...last } = look.read();
      look.write({ ...last, downloaded: offered.digest });
    },

    async install(seen, step) {
      const before = await readHost(run);
      const { staged: waits } = before.status;
      const isHere =
        waits?.downloadOnly === true &&
        waits.image !== undefined &&
        idOf(waits.image.imageDigest) === seen;
      let digest: string;
      let after: Host;
      const what = "The update couldn't be prepared.";
      if (isHere) {
        // This works without a network, and brings exactly the one that is here.
        step("Getting the new version ready");
        digest = waits.image!.imageDigest;
        const command = ["bootc", "upgrade", "--from-downloaded"];
        after = await change(command, what);
      } else {
        digest = (await find(seen, step)).offered.digest;
        await checkSpace();
        step("Downloading the new version");
        after = await change(["bootc", "upgrade", "--quiet"], what);
      }
      const { staged } = after.status;
      if (!staged?.image || staged.downloadOnly) {
        throw new AgentProblem(
          "The update was downloaded, but it isn't ready to start. Try again.",
        );
      }
      const { offered: _, waitingSince: __, ...last } = look.read();
      look.write(last);
      // bootc can't be told which one to take, and a newer one may have come out in these seconds.
      if (staged.image.imageDigest !== digest) {
        throw new AgentProblem(
          "A newer update than the one you saw came out and is ready now. Restart this machine to use it.",
        );
      }
    },

    async restartNeededSince() {
      const { staged, rollbackQueued } = (await readHost(run)).status;
      const isStaged = staged !== undefined && !staged.downloadOnly;
      if (!isStaged && !rollbackQueued) return undefined;
      const paths = [
        ...(isStaged ? ["run/ostree/staged-deployment"] : []),
        // bootc writes it with every change of what starts next, but leaves it when that is taken back.
        "run/reboot-required",
        // This link is made anew when another entry becomes the first one.
        "boot/loader",
        // The start of the machine is before the change, but close enough when nothing else is there.
        "proc/1",
      ];
      for (const path of paths) {
        const stats = lstatSync(join(root, path), { throwIfNoEntry: false });
        if (stats) return stats.mtime.toISOString();
      }
      return undefined;
    },

    async previous() {
      const { status } = await readHost(run);
      const before = status.rollback?.image;
      if (!before || status.rollbackQueued) return undefined;
      return {
        id: idOf(before.imageDigest),
        name: shorten(
          changeTo(status.booted?.image, toOffered(before)!).to,
          200,
        ),
      };
    },

    async goBack(seen, step) {
      step("Preparing the previous system");
      const host = await readHost(run);
      const { rollback, rollbackQueued } = host.status;
      if (!rollback?.image || idOf(rollback.image.imageDigest) !== seen) {
        throw new AgentProblem(
          "The previous system is another one by now. Look at it and try again.",
        );
      }
      const source = sourceOf(host);
      // Otherwise the next night would bring back what the person has just left.
      const at = now().toISOString();
      if (source) look.setPause({ image: source, at });
      // A second "bootc rollback" would take the first one back.
      if (rollbackQueued) return;
      const what = "The previous system couldn't be prepared.";
      const after = await change(["bootc", "rollback"], what);
      if (!after.status.rollbackQueued) {
        throw new AgentProblem(
          "The previous system isn't ready to start. Try again.",
        );
      }
    },

    async switchTo(version, step) {
      const name = describeVersion(version);
      step(`Looking for the version of ${name}`);
      const host = await readHost(run);
      const source = sourceOf(host);
      if (!source) throw new AgentProblem(withoutSource(host));
      const repository = repositoryOf(source);
      const failed = `The version of ${name} couldn't be prepared.`;
      const { digest, zfs } = await inspectImage(
        run,
        `${repository}:${version}`,
      ).catch((error: unknown) => {
        throw new AgentProblem(
          /manifest unknown/i.test(String(error))
            ? "This version isn't there anymore. Choose another one."
            : problemOf(String(error), failed),
        );
      });
      if (digest === host.status.booted?.image?.imageDigest) {
        throw new AgentProblem("This machine already runs that version.");
      }
      await checkPools(zfs, version);
      await checkSpace();
      step(`Downloading the version of ${name}`);
      const before = look.pause();
      // First, so that a kill in the middle can't lose where updates come from.
      look.setPause({ image: source, at: now().toISOString() });
      const exact = `${repository}@${digest}`;
      try {
        const { status } = await switchImage(host, exact, failed);
        if (status.staged?.image?.imageDigest !== digest) {
          throw new AgentProblem(`${failed} Try again.`);
        }
      } catch (error) {
        look.setPause(before);
        throw error;
      }
    },

    async resume(step) {
      const host = await readHost(run);
      const spec = host.spec.image?.image;
      const pause = pauseOf(spec);
      if (!pause) {
        look.setPause(undefined);
        return;
      }
      if (hasDigest(spec!)) {
        await checkSpace();
        step("Downloading the newest version");
        await switchImage(
          host,
          pause.image,
          "The newest version couldn't be prepared.",
        );
      } else if (host.status.rollbackQueued) {
        // The machine hasn't left yet. The same command takes that back.
        step("Staying with the version that runs");
        await change(["bootc", "rollback"], "The version couldn't be kept.");
      }
      look.setPause(undefined);
      const { waitingSince: _, ...last } = look.read();
      look.write(last);
      step("Looking for updates");
      // It can be tried again at any time.
      await refresh();
    },
  };
}

/** What ZFS of this version knows, as the newer one that runs here describes it. */
function featuresOf(
  zfs: string | undefined,
  folder: string,
): Set<string> | undefined {
  const [, release] = /^(\d+\.\d+)\./.exec(zfs ?? "") ?? [];
  if (!release) return undefined;
  try {
    const name = readdirSync(folder).find(
      (one) =>
        one === `openzfs-${release}-linux` || one === `openzfs-${release}`,
    );
    if (!name) return undefined;
    const words = readFileSync(join(folder, name), "utf8")
      .replace(/#.*$/gm, "")
      .split(/[\s,]+/)
      .filter(Boolean);
    return new Set(words);
  } catch {
    return undefined;
  }
}

const withoutSource = ({ status: { booted, staged } }: Host) =>
  booted?.incompatible || staged?.incompatible
    ? 'Somebody has added packages to the system of this machine, so it can\'t update. Run "sudo rpm-ostree reset" on it, and restart it.'
    : "The system of this machine doesn't say where its updates come from. Update it on the machine itself.";

const nameOf = ({ version, imageDigest }: Image) =>
  shorten(version ?? imageDigest.split(":")[1]!.slice(0, 12), 100);

const toOffered = (from: Image | undefined): Offered | undefined =>
  from && {
    image: from.image.image,
    digest: from.imageDigest,
    ...(from.version && { version: from.version }),
  };

/** 64 characters, as long as an id can be. */
function idOf(digest: string): string {
  const [algorithm, value = ""] = digest.split(":");
  return algorithm === "sha256" && value.length === 64
    ? value
    : createHash("sha256").update(digest).digest("hex");
}

/** Two images of the same version differ only in their digest, so then that one is shown. */
function changeTo(running: Image | undefined, next: Offered) {
  const short = (digest: string) => digest.split(":")[1]!.slice(0, 12);
  const useful = next.version && next.version !== running?.version;
  const to = useful ? next.version! : short(next.digest);
  const from =
    running &&
    (useful && running.version ? running.version : short(running.imageDigest));
  return { ...(from && { from: shorten(from, 100) }), to: shorten(to, 100) };
}

/**
 * Reads what `bootc upgrade --check` says, because it has no other form for that. The status only has an
 * update that was found once, also when it's gone again.
 */
function parseCheck(out: string, source: string): Offered | undefined {
  if (/^No (changes in|update available)/m.test(out)) return undefined;
  const digest = out.match(/^\s*Digest: ([a-z0-9]+:[0-9a-f]{32,})\s*$/m)?.[1];
  const version = out.match(/^\s*Version: (.+?)\s*$/m)?.[1];
  if (!/^Update available for:/m.test(out) || !digest) {
    throw new Error(`bootc gave an unknown answer: ${out}`);
  }
  return {
    image: source,
    digest,
    ...(version && { version: shorten(version, 200) }),
  };
}

const unsigned =
  "The update doesn't have the signature that this machine asks for, so it wasn't installed.";

function problemOf(error: string, what: string): string {
  console.error(shorten(error, 8000));
  if (/no space left|free space|min-free-space/i.test(error)) {
    return "This machine doesn't have enough free space for the update. Free up some space, and try again.";
  }
  if (/certificate has expired or is not yet valid/i.test(error)) {
    return "The clock of this machine is wrong, so it can't check its updates. Set the clock, and try again.";
  }
  if (
    /no such host|dial tcp|timeout|connection (refused|reset)|network is unreachable|no route to host/i.test(
      error,
    )
  ) {
    return "This machine can't reach the server with its updates. Check its internet connection, and try again.";
  }
  if (/signature|rejected by policy/i.test(error)) return unsigned;
  if (/manifest unknown|unauthorized|denied|name unknown/i.test(error)) {
    return 'The image with the updates of this machine isn\'t there anymore, or nobody may read it. Run "sudo bootc upgrade --check" on this machine to see why.';
  }
  const said = error.match(/^error: (.+)$/m)?.[1];
  return `${what} Run "sudo bootc upgrade" on this machine to see why.${said ? ` It said: ${shorten(said, 200)}` : ""}`;
}
