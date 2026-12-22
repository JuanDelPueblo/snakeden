import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { LastLook } from "./last-look.ts";
import type { UpdatesReport } from "./protocol.ts";
import { run as runProgram, type Run } from "./run.ts";
import { flag, object, oneOf, optional, text } from "./shape.ts";
import { shorten } from "./store.ts";
import { HelperProblem, type SystemUpdater } from "./system.ts";

const minute = 60_000;
/** A whole system over a slow line. */
const longestDownloadMs = 6 * 60 * minute;
const quickMs = 2 * minute;

const image = object({
  image: object({ image: text(500) }),
  version: optional(text(300)),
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
  spec: object({ image: optional(object({ image: text(500) })) }),
  status: object({
    booted: optional(entry),
    /** Runs after the next restart. */
    staged: optional(entry),
    rollback: optional(entry),
    rollbackQueued: optional(flag),
  }),
});
export type Host = ReturnType<typeof parseHost>;

/** What `bootc status` says. Without `booted`, the running system isn't an image. */
export async function readHost(run: Run): Promise<Host> {
  const command = ["bootc", "status", "--json", "--format-version=1"];
  const { code, out, error } = await run(command, { timeoutMs: quickMs });
  if (code !== 0) throw new Error(`bootc status failed: ${error}`);
  return parseHost(JSON.parse(out));
}

/** An image doesn't say what in it is for security. */
const nothing: UpdatesReport = {
  id: "none",
  count: 0,
  securityCount: 0,
  items: [],
};

type Offered = { image: string; digest: string; version?: string };

export type BootcOptions = {
  run?: Run;
  look?: LastLook;
  /** Where the files of the system are. */
  root?: string;
};

/** A system that is one image, with `bootc`. Docker and all other programs of the system are part of it. */
export function bootcUpdater(options: BootcOptions = {}): SystemUpdater {
  const { run = runProgram, look = new LastLook(), root = "/" } = options;

  /** Asks where the image comes from, and gives back why that failed. */
  async function refresh(): Promise<string | undefined> {
    const host = await readHost(run);
    const source = host.spec.image?.image;
    let found: { offered?: Offered } | { problem: string };
    if (!source) {
      found = { problem: withoutSource(host) };
    } else {
      found = await run(["bootc", "upgrade", "--check"], { timeoutMs: quickMs })
        .then((answer) =>
          answer.code === 0
            ? { offered: parseCheck(answer.out, source) }
            : {
                problem: problemOf(answer.error, "Looking for updates failed."),
              },
        )
        .catch((error: unknown) => {
          console.error(error);
          return {
            problem:
              'Looking for updates failed or took too long. Run "sudo bootc upgrade --check" on this machine to see why.',
          };
        });
    }
    if ("problem" in found) {
      look.write({ ...look.read(), problem: found.problem });
      return found.problem;
    }
    look.write({
      checkedAt: new Date().toISOString(),
      ...(found.offered && { offered: found.offered }),
    });
    return undefined;
  }

  /** The image that an update would bring, unless it runs or is prepared already. */
  function waiting({ spec, status }: Host): Offered | undefined {
    const { booted, staged } = status;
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
      offered.image === spec.image?.image &&
      here.every((one) => one?.imageDigest !== offered.digest)
      ? offered
      : undefined;
  }

  return {
    kind: "image",

    async findUpdates(wanted) {
      let host: Host;
      try {
        if (wanted) await refresh();
        host = await readHost(run);
      } catch (error) {
        console.error(error);
        return {
          ...nothing,
          checkedAt: look.read().checkedAt,
          problem:
            'This machine couldn\'t say what its system is. Run "sudo bootc status" on it to see why.',
        };
      }
      const { checkedAt, problem } = look.read();
      const offered = waiting(host);
      return {
        ...nothing,
        checkedAt,
        problem: host.spec.image ? problem : withoutSource(host),
        ...(offered && {
          id: idOf(offered.digest),
          count: 1,
          items: [
            {
              name: shorten(offered.image, 200),
              ...change(host.status.booted?.image, offered),
            },
          ],
        }),
      };
    },

    async install(seen, step) {
      step("Looking for updates");
      const problem = await refresh();
      if (problem) throw new HelperProblem(problem);
      const offered = waiting(await readHost(run));
      if ((offered ? idOf(offered.digest) : nothing.id) !== seen) {
        throw new HelperProblem(
          "There are other updates by now. Look at them and try again.",
        );
      }
      if (!offered) return;

      step("Downloading 1 update");
      const { code, error } = await run(["bootc", "upgrade", "--quiet"], {
        timeoutMs: longestDownloadMs,
      });
      if (code !== 0) {
        throw new HelperProblem(
          problemOf(error, "The update couldn't be prepared."),
        );
      }
      const { staged } = (await readHost(run)).status;
      if (!staged?.image || staged.downloadOnly) {
        throw new HelperProblem(
          "The update was downloaded, but it isn't ready to start. Try again.",
        );
      }
      const { checkedAt } = look.read();
      look.write({ checkedAt });
      // bootc can't be told which one to take, and a newer one may have come out in these seconds.
      if (staged.image.imageDigest !== offered.digest) {
        throw new HelperProblem(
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
        name: shorten(change(status.booted?.image, toOffered(before)!).to, 200),
      };
    },

    async goBack(seen, step) {
      step("Preparing the previous system");
      const { rollback, rollbackQueued } = (await readHost(run)).status;
      if (!rollback?.image || idOf(rollback.image.imageDigest) !== seen) {
        throw new HelperProblem(
          "The previous system is another one by now. Look at it and try again.",
        );
      }
      // A second "bootc rollback" would take the first one back.
      if (rollbackQueued) return;
      const { code, error } = await run(["bootc", "rollback"], {
        timeoutMs: 10 * minute,
      });
      if (code !== 0) {
        throw new HelperProblem(
          problemOf(error, "The previous system couldn't be prepared."),
        );
      }
      if (!(await readHost(run)).status.rollbackQueued) {
        throw new HelperProblem(
          "The previous system isn't ready to start. Try again.",
        );
      }
    },
  };
}

const withoutSource = ({ status: { booted, staged } }: Host) =>
  booted?.incompatible || staged?.incompatible
    ? 'Somebody has added packages to the system of this machine, so it can\'t update. Run "sudo rpm-ostree reset" on it, and restart it.'
    : "The system of this machine doesn't say where its updates come from. Update it on the machine itself.";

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
function change(running: Image | undefined, next: Offered) {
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
  if (/signature|rejected by policy/i.test(error)) {
    return "The update doesn't have the signature that this machine asks for, so it wasn't installed. Look for updates again later.";
  }
  if (/manifest unknown|unauthorized|denied|name unknown/i.test(error)) {
    return 'The image with the updates of this machine isn\'t there anymore, or nobody may read it. Run "sudo bootc upgrade --check" on this machine to see why.';
  }
  const said = error.match(/^error: (.+)$/m)?.[1];
  return `${what} Run "sudo bootc upgrade" on this machine to see why.${said ? ` It said: ${shorten(said, 200)}` : ""}`;
}
