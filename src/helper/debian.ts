import { createHash } from "node:crypto";
import { existsSync, readFileSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import { LastLook } from "./last-look.ts";
import type { UpdatesReport } from "./protocol.ts";
import { run as runProgram, type Run } from "./run.ts";
import { shorten } from "./store.ts";
import { HelperProblem, type Step, type SystemUpdater } from "./system.ts";

type Item = UpdatesReport["items"][number];
type Answer = Awaited<ReturnType<Run>>;

const minute = 60_000;
/** Building modules for a new kernel can take very long on a small machine, and nothing may cut that off. */
const longestInstallMs = 6 * 60 * minute;
const megabyte = 1000 * 1000;
const spareBytes = 100 * megabyte;
/** A kernel with the files that it starts from. */
const kernelBytes = 150 * megabyte;

/**
 * "upgrade" never removes a package, so neither Docker nor the running kernel can go, and with new packages
 * it still brings new kernels. An update that needs a removal waits for a person. The list, the download and
 * the installation all use the same words, so they are about the same packages.
 */
const plan = [
  "--fix-broken",
  "--with-new-pkgs",
  "--no-remove",
  "-o",
  "APT::Get::AutomaticRemove=false",
  "upgrade",
];
const keepChangedFiles = ["--force-confdef", "--force-confold"];

const environment = {
  LC_ALL: "C",
  DEBIAN_FRONTEND: "noninteractive",
  // Only list what still uses old files. Otherwise needrestart could restart Docker, and with it every app,
  // or the process that installs.
  NEEDRESTART_MODE: "l",
  APT_LISTCHANGES_FRONTEND: "none",
  APT_LISTBUGS_FRONTEND: "none",
};

const otherUpdates =
  "There are other updates by now. Look at them and try again.";
const busy =
  "Another program is busy with updates on this machine. Try again when it's done.";

export type DebianOptions = {
  run?: Run;
  look?: LastLook;
  /** Where the files of the system are. */
  root?: string;
  freeBytes?: (path: string) => number;
  timing?: Partial<typeof defaultTiming>;
};
const defaultTiming = {
  /** How long to wait for another program that uses apt. */
  lookWaitMs: 15_000,
  installWaitMs: 10 * minute,
  pollMs: 3_000,
};

/** Debian and what descends from it, with `apt-get`. */
export function debianUpdater(options: DebianOptions = {}): SystemUpdater {
  const { run = runProgram, look = new LastLook(), root = "/" } = options;
  const timing = { ...defaultTiming, ...options.timing };
  const freeBytes =
    options.freeBytes ??
    ((path: string) => {
      const { bavail, bsize } = statfsSync(path);
      return bavail * bsize;
    });

  /** Repeats the command while another program is in the way, because apt then hasn't changed anything. */
  async function patiently(
    command: string[],
    { until, timeoutMs, step }: Patience,
  ): Promise<Answer> {
    for (;;) {
      const answer = await run(command, { timeoutMs, environment });
      if (answer.code === 0 || !isLocked(answer)) return answer;
      if (performance.now() >= until) throw new HelperProblem(busy);
      step?.("Waiting for another program to finish");
      await Bun.sleep(timing.pollMs);
    }
  }

  /** Asks the sources, and gives back why that failed. */
  async function refresh(patience: Patience): Promise<string | undefined> {
    let problem: string | undefined;
    try {
      const command = [
        "apt-get",
        // Without this, it says that all is well when a source couldn't be reached.
        "-o",
        "APT::Update::Error-Mode=any",
        "-o",
        "Acquire::Retries=1",
        "update",
      ];
      const answer = await patiently(command, patience);
      if (answer.code !== 0) problem = lookProblem(answer);
    } catch (error) {
      if (!(error instanceof HelperProblem)) console.error(error);
      problem =
        error instanceof HelperProblem
          ? error.message
          : "Looking for updates took too long. Check the internet connection of this machine, and try again.";
    }
    look.write(
      problem
        ? { ...look.read(), problem }
        : { checkedAt: new Date().toISOString() },
    );
    return problem;
  }

  /** Changes nothing and waits for nobody. */
  async function waiting(): Promise<Item[]> {
    const command = ["apt-get", "--simulate", ...plan];
    const answer = await run(command, { environment });
    if (answer.code !== 0) throw new HelperProblem(listProblem(answer));
    return parseSimulation(answer.out);
  }

  async function checkSpace(items: Item[]): Promise<void> {
    // It says no to its own question, so it only tells the sizes.
    const command = ["apt-get", "--assume-no", "-o", "Debug::NoLocking=1"];
    const { out } = await run([...command, ...plan], { environment });
    const sizes = parseSizes(out);
    const boot = join(root, "boot");
    const needs = [
      { path: join(root, "var/cache/apt/archives"), bytes: sizes.download },
      { path: join(root, "usr"), bytes: sizes.installed },
      ...(items.some(({ name }) => /^linux-image-\d/.test(name))
        ? [{ path: boot, bytes: kernelBytes }]
        : []),
    ].filter(({ path }) => existsSync(path));
    const volumes = Map.groupBy(needs, ({ path }) => statSync(path).dev);
    for (const parts of volumes.values()) {
      const [{ path } = { path: root }] = parts;
      const missing =
        parts.reduce((sum, { bytes }) => sum + bytes, spareBytes) -
        freeBytes(path);
      if (missing <= 0) continue;
      const amount = `${Math.ceil(missing / megabyte)} MB`;
      throw new HelperProblem(
        path === boot
          ? `The part of the disk for kernels is too full by ${amount}. Run "sudo apt autoremove" on this machine, and try again.`
          : `This machine doesn't have enough free space for the updates. Free up ${amount}, and try again.`,
      );
    }
  }

  return {
    kind: "packages",

    async findUpdates(wanted) {
      if (wanted) {
        await refresh({
          until: performance.now() + timing.lookWaitMs,
          timeoutMs: 3 * minute,
        });
      }
      const { checkedAt, problem } = look.read();
      try {
        const items = await waiting();
        return { ...reportOf(items), checkedAt, problem };
      } catch (error) {
        if (!(error instanceof HelperProblem)) console.error(error);
        return {
          ...reportOf([]),
          checkedAt,
          problem:
            error instanceof HelperProblem
              ? error.message
              : "This machine couldn't list its updates. Try again later.",
        };
      }
    },

    async install(seen, step) {
      const until = performance.now() + timing.installWaitMs;
      const patience = (title: string, timeoutMs: number) => {
        step(title);
        // Afterwards the person sees again what it does.
        let waited = false;
        return {
          until,
          timeoutMs,
          step(wait: string) {
            if (!waited) step(wait);
            waited = true;
          },
        };
      };

      const looking = patience("Looking for updates", longestInstallMs);
      // Apt refuses everything until an installation that was cut off is finished.
      const repair = ["dpkg", ...keepChangedFiles, "--configure", "-a"];
      const repaired = await patiently(repair, looking);
      if (repaired.code !== 0) throw installProblem(repaired);
      const problem = await refresh({ ...looking, timeoutMs: 10 * minute });
      if (problem === busy) throw new HelperProblem(busy);

      // One source that is gone for good shouldn't keep the updates of all others away.
      const items = await waiting();
      if (idOf(items) !== seen) throw new HelperProblem(otherUpdates);
      if (items.length === 0) return;
      const updates = `${items.length} ${items.length === 1 ? "update" : "updates"}`;

      await checkSpace(items);
      const downloaded = await patiently(
        ["apt-get", "--yes", "--download-only", ...plan],
        patience(`Downloading ${updates}`, longestInstallMs),
      );
      if (downloaded.code !== 0) throw downloadProblem(downloaded);

      // The download takes a while, and another program may have asked the sources meanwhile. "--no-download"
      // would settle that too, but apt then fails on sources that are a folder of this machine.
      if (idOf(await waiting()) !== seen) throw new HelperProblem(otherUpdates);
      const installed = await patiently(
        [
          "apt-get",
          "--yes",
          ...keepChangedFiles.flatMap((one) => [
            "-o",
            `Dpkg::Options::=${one}`,
          ]),
          ...plan,
        ],
        patience(`Installing ${updates}`, longestInstallMs),
      );
      if (installed.code !== 0) throw installProblem(installed);

      const agreed = new Set(items.map(pairOf));
      const left = (await waiting()).filter((item) => agreed.has(pairOf(item)));
      if (left.length > 0) {
        throw new HelperProblem(
          `${left.length} of ${updates} didn't get installed, for example ${shorten(left[0]!.name, 100)}. Try again.`,
        );
      }
      // Otherwise the files of all updates pile up on the disk.
      await run(["apt-get", "clean"], { environment }).catch(console.error);
    },

    async restartNeededSince() {
      const dates = [
        changedAt(join(root, "run/reboot-required")),
        await newerKernelSince(),
      ].filter((one) => one !== undefined);
      return dates.length > 0
        ? new Date(Math.min(...dates)).toISOString()
        : undefined;
    },
  };

  /**
   * Compares the versions of packages, because a new build of a kernel can have the same name as the one
   * before. It only looks at kernels of the same kind that arrived since the machine started. So a kernel of
   * the host, one that somebody built, and one that somebody passed over on purpose all raise no alarm.
   */
  async function newerKernelSince(): Promise<number | undefined> {
    const release = read("proc/sys/kernel/osrelease")?.trim() ?? "";
    // For example "#1 SMP PREEMPT_DYNAMIC Debian 6.12.38-1 (2025-07-16)"
    const running = read("proc/version")?.match(/ Debian (\d\S*) \(/)?.[1];
    const kind = kernelKind(release);
    const startedAt =
      Number(read("proc/stat")?.match(/^btime (\d+)$/m)?.[1]) * 1000;
    if (!running || !kind || !startedAt) return undefined;

    const format = "${Package}\\t${Version}\\t${db:Status-Status}\\n";
    const query = ["dpkg-query", "--show", `--showformat=${format}`];
    // It fails when there is no such package.
    const { out } = await run([...query, "linux-image-[0-9]*"], {
      environment,
    });
    const arrivals: number[] = [];
    for (const line of out.split("\n")) {
      const [name = "", version = "", status] = line.split("\t");
      const its = name.replace(/^linux-image-/, "").replace(/-unsigned$/, "");
      if (status !== "installed" || kernelKind(its) !== kind) continue;
      if (!existsSync(join(root, `boot/vmlinuz-${its}`))) continue;
      // The files of the kernel have the date when it was built, and this list that of the installation.
      const at = changedAt(join(root, `var/lib/dpkg/info/${name}.list`));
      if (at === undefined || at < startedAt) continue;
      const compare = ["dpkg", "--compare-versions", version, "gt", running];
      if ((await run(compare)).code === 0) arrivals.push(at);
    }
    return arrivals.length > 0 ? Math.min(...arrivals) : undefined;
  }

  function read(path: string): string | undefined {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return undefined;
    }
  }
}

type Patience = {
  until: number;
  timeoutMs: number;
  step?: Step;
};

function changedAt(path: string): number | undefined {
  return statSync(path, { throwIfNoEntry: false })?.mtimeMs;
}

/** "cloud-amd64" for "6.12.38+deb13-cloud-amd64", and "amd64" for "6.1.0-32-amd64". */
const kernelKind = (release: string) =>
  release.match(/^\d+\.\d+[^-]*(?:-\d[^-]*)?-([a-z][\w-]*)$/)?.[1];

/** Reads lines such as "Inst libc6 [2.41-12] (2.41-12+deb13u6 Debian-Security:13/stable-security [amd64])". */
export function parseSimulation(out: string): Item[] {
  const items: Item[] = [];
  for (const line of out.split("\n")) {
    const [, name, from, to, origins = ""] =
      line.match(/^Inst (\S+)(?: \[([^\]]*)\])?(?: \((\S+)([^)]*)\))?/) ?? [];
    if (!name) continue;
    items.push({
      name,
      ...(from && { from }),
      ...(to && { to }),
      ...(/[ ,]Debian-Security:/.test(origins) && { security: true }),
    });
  }
  return items;
}

const pairOf = ({ name, to }: Item) => `${name} ${to ?? ""}`;
const idOf = (items: Item[]) =>
  createHash("sha256")
    .update(items.map(pairOf).sort().join("\n"))
    .digest("hex");

function reportOf(items: Item[]): UpdatesReport {
  const rank = ({ security }: Item) => (security ? 0 : 1);
  const sorted = items.toSorted(
    (a, b) => rank(a) - rank(b) || (a.name < b.name ? -1 : 1),
  );
  return {
    id: idOf(items),
    count: items.length,
    securityCount: items.filter(({ security }) => security).length,
    items: sorted.slice(0, 200).map(({ name, from, to, security }) => ({
      name: shorten(name, 200),
      ...(from && { from: shorten(from, 100) }),
      ...(to && { to: shorten(to, 100) }),
      ...(security && { security }),
    })),
  };
}

/** Reads "Need to get 1200 kB/21.3 MB of archives." and "After this operation, 291 kB of additional ...". */
export function parseSizes(out: string): {
  download: number;
  installed: number;
} {
  const units = { "": 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12 };
  const size = (pattern: RegExp) => {
    const [, amount, unit = ""] = out.match(pattern) ?? [];
    return amount ? Number(amount) * units[unit as keyof typeof units] : 0;
  };
  return {
    download: size(/^Need to get ([\d.]+) ([kMGT]?)B[ /]/m),
    installed: size(
      /^After this operation, ([\d.]+) ([kMGT]?)B of additional disk space/m,
    ),
  };
}

const wordsOf = ({ out, error }: Answer) => `${error}\n${out}`;

const isLocked = (answer: Answer) =>
  /Could not get lock|Unable to acquire the dpkg|lock was locked by/.test(
    answer.error,
  );
const isFull = (answer: Answer) =>
  /No space left on device|enough free space in/.test(wordsOf(answer));
const isOffline = (answer: Answer) =>
  /Temporary failure resolving|Could not resolve|Could not connect|Unable to connect|Connection (failed|timed out|refused)|Network is unreachable|No route to host/i.test(
    answer.error,
  );

const full =
  "The disk of this machine is full. Free up some space, and try again.";
const offline =
  "This machine can't reach the servers with its updates. Check its internet connection, and try again.";

/** Quotes what apt complains about first. */
function complaint({ error }: Answer): string {
  const words = error.match(/^E: (.+)$/m)?.[1]?.trim();
  return words ? ` It said: ${shorten(words, 200)}` : "";
}

function lookProblem(answer: Answer): string {
  const { out, error } = answer;
  if (isFull(answer)) return full;
  if (/is not valid yet/.test(error)) {
    return "The clock of this machine is wrong, so it can't check its updates. Set the clock, and try again.";
  }
  const mistake = mistakeInSources(answer);
  if (mistake) return mistake;
  // When only one of several places can't be reached, the connection of the machine isn't the cause.
  if (isOffline(answer) && !/^(Hit|Get):\d/m.test(out)) return offline;
  const source =
    error.match(/^E: The repository '(\S+ \S+)/m)?.[1] ??
    error.match(/^E: .*?\bhttps?:\/\/([^/\s:]+)/m)?.[1];
  if (source) {
    return `The updates from ${shorten(source, 200)} can't be checked. Try again later. If that doesn't help, correct this source on the machine.`;
  }
  return `Looking for updates failed. Run "sudo apt update" on this machine to see why.${complaint(answer)}`;
}

function mistakeInSources({ error }: Answer): string | undefined {
  const file = error.match(
    /^E: Malformed .*(\/etc\/apt\/sources\.list[\w./+-]*)/m,
  )?.[1];
  return file
    ? `The file ${shorten(file, 200)} on this machine has a mistake. Correct it, and try again.`
    : undefined;
}

const listProblem = (answer: Answer) =>
  isFull(answer)
    ? full
    : (mistakeInSources(answer) ??
      `This machine couldn't list its updates. Run "sudo apt upgrade" on it to see why.${complaint(answer)}`);

/** Everything goes to the log of the machine, but apt can repeat itself thousands of times. */
const writeDown = ({ out, error }: Answer) =>
  console.error(`${shorten(error, 8000)}\n${out.slice(-8000)}`);

function downloadProblem(answer: Answer): HelperProblem {
  writeDown(answer);
  if (isFull(answer)) return new HelperProblem(full);
  if (isOffline(answer)) return new HelperProblem(offline);
  return new HelperProblem(
    `The updates couldn't be downloaded. Look for updates again, and then try again.${complaint(answer)}`,
  );
}

function installProblem(answer: Answer): HelperProblem {
  writeDown(answer);
  if (isFull(answer)) return new HelperProblem(full);
  const failed = wordsOf(answer).match(
    /Errors were encountered while processing:\s+(\S+)/,
  )?.[1];
  return new HelperProblem(
    failed
      ? `${shorten(failed.replace(/^.*\/|_.*$/g, ""), 100)} couldn't be installed. Run "sudo dpkg --configure -a" on this machine to see why.`
      : `The updates couldn't be installed. Run "sudo apt upgrade" on this machine to see why.${complaint(answer)}`,
  );
}
