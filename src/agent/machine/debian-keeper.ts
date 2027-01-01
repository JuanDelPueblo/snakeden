import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "../run.ts";
import systemScript from "./debian-system.sh" with { type: "text" };
import type { DebianWant } from "./debian-types.ts";
import {
  isAsWanted,
  type Paths,
  putFile,
  readOptional,
  removeFile,
  type WantedFile,
} from "./files.ts";
import type { Found } from "./plan.ts";
import { ask, lines, must } from "./programs.ts";
import { MachineProblem } from "./types.ts";

// The script that keeps older systems and chooses a kernel that has everything. debian-system.sh explains it.

type KeeperPaths = Pick<Paths, "etc" | "helpers">;

export const systemProgram = ({ helpers }: Pick<Paths, "helpers">) =>
  join(helpers, "system");
/** How many older systems stay. Without this file, the script keeps none. */
export const systemsFile = (etc: string) => join(etc, "snakeden/system");

/** The hook of apt leaves it when an update went on without that. The next system that is kept takes it away. */
const failedFile = (etc: string) => `${systemsFile(etc)}-failed`;

const mark = "# SnakeDen writes this file.";

function keeperFiles(paths: KeeperPaths): WantedFile[] {
  const program = systemProgram(paths);
  const { etc } = paths;
  return [
    { path: program, content: systemScript, mode: 0o755 },
    {
      path: join(etc, "grub.d/42_snakeden"),
      content: `#!/bin/sh\n${mark}\n[ ! -x ${program} ] || exec ${program} menu\n`,
      mode: 0o755,
    },
    {
      path: join(etc, "apt/apt.conf.d/80snakeden-system"),
      // An update that closes a hole goes on, also when there is no room to keep the system before.
      content: `// SnakeDen writes this file.
DPkg::Pre-Install-Pkgs { "${program} before-packages || touch ${failedFile(etc)}"; };
DPkg::Tools::Options::${program}::Version "2";
DPkg::Post-Invoke { "${program} refresh || true"; };
`,
      mode: 0o644,
    },
    {
      path: join(etc, "systemd/system", unit),
      content: `${mark}
[Unit]
Description=Stay with the system that was chosen at the start
RequiresMountsFor=/var/lib/snakeden
Before=docker.service snakeden-agent.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${program} settle

[Install]
WantedBy=multi-user.target
`,
      mode: 0o644,
    },
  ];
}
const unit = "snakeden-system.service";

export const isKeeperReady = (paths: KeeperPaths) =>
  keeperFiles(paths).every(isAsWanted) && isEnabled(unit, paths);

export async function putKeeper(run: Run, paths: KeeperPaths): Promise<void> {
  keeperFiles(paths).forEach(putFile);
  await enable([unit], run);
}

/** Whether a unit of SnakeDen starts with the machine. */
export const isEnabled = (
  name: string,
  { etc }: Pick<Paths, "etc">,
  target = "multi-user.target",
) =>
  lstatSync(join(etc, "systemd/system", `${target}.wants`, name), {
    throwIfNoEntry: false,
  }) !== undefined;

export async function enable(units: string[], run: Run): Promise<void> {
  const sentence = "Couldn't prepare the next start of this machine.";
  await must(run, ["systemctl", "daemon-reload"], sentence);
  await must(run, ["systemctl", "enable", "--quiet", ...units], sentence);
}

export type NextKernel = {
  version: string;
  /** What it doesn't have, although this machine needs it. */
  lacks?: "zfs" | "initrd";
  /** The one that starts instead of it. */
  instead?: string;
};

/** The newest kernel of this machine. Undefined when the script isn't here, or finds none. */
export async function nextKernel(
  run: Run,
  paths: Pick<Paths, "helpers">,
): Promise<NextKernel | undefined> {
  const out = await ask(run, [systemProgram(paths), "kernel"]);
  const [version, state, instead] = (out ?? "").trimEnd().split("\t");
  if (!version || !state) return undefined;
  return {
    version,
    ...(state !== "ready" && { lacks: state as "zfs" | "initrd" }),
    ...(instead && { instead }),
  };
}

export type KeptSystem = {
  id: string;
  /** ISO date */
  at: string;
  kernel: string;
  why: string;
};

/** The older systems that are kept, newest first. */
export async function keptSystems(
  run: Run,
  paths: Pick<Paths, "helpers">,
): Promise<KeptSystem[]> {
  const out = await ask(run, [systemProgram(paths), "list"], {
    timeoutMs: 60_000,
  });
  return lines(out)
    .map((line) => {
      const [id = "", at = "", kernel = "", why = ""] = line.split("\t");
      return { id, at, kernel, why };
    })
    .toReversed();
}

/** Makes an older system the one from the next start on. */
export async function startOlder(
  id: string,
  run: Run,
  paths: Pick<Paths, "helpers">,
): Promise<void> {
  const known = await keptSystems(run, paths);
  if (!known.some((one) => one.id === id)) {
    throw new MachineProblem("This older system isn't there any more.");
  }
  await must(
    run,
    [systemProgram(paths), "back", id],
    "Couldn't go back to the older system.",
    { timeoutMs: 5 * 60_000 },
  );
}

/** What keeps older systems from being kept, asked of the script even when it isn't here yet. */
const askScript = async (command: string, run: Run) =>
  (await ask(run, ["sh", "-s", command], { input: systemScript }))?.trim();

/** Compares what `snapshots` in [updates] says with the machine. */
export async function lookAtSystems(
  { updates }: Pick<DebianWant, "updates">,
  run: Run,
  paths: KeeperPaths,
): Promise<Found> {
  const found: Found = { changes: [], problems: [] };
  const wanted = updates?.snapshots;
  const now = readOptional(systemsFile(paths.etc));
  if (wanted === undefined) {
    if (now === undefined) return found;
    const kept = await keptSystems(run, paths);
    found.changes.push({
      title: "Stop keeping the system before updates",
      details:
        kept.length > 0
          ? [`Older systems that are deleted: ${kept.length}`]
          : [],
    });
    return found;
  }
  const reason = await askScript("check", run);
  if (reason) {
    found.problems.push(
      `snapshots in [updates] of machine.toml doesn't work here. ${reason}`,
    );
    return found;
  }
  if (existsSync(failedFile(paths.etc))) {
    found.problems.push(
      `The system from before the last update couldn't be kept. "sudo ${systemProgram(paths)} take test" on the machine shows why.`,
    );
  }
  const mixed = lines(await askScript("mixed", run));
  if (now === `${wanted}\n` && mixed.length === 0 && isKeeperReady(paths)) {
    return found;
  }
  found.changes.push({
    title: "Keep the system before updates",
    details: [
      `The newest ${wanted} stay, and the machine can start each of them.`,
      ...(mixed.length > 0
        ? [`These folders don't go back with the system: ${mixed.join(", ")}`]
        : []),
    ],
    ...(mixed.length > 0 && {
      warning: "Docker and all apps stop for a moment.",
    }),
  });
  return found;
}

export async function changeSystems(
  { updates }: Pick<DebianWant, "updates">,
  run: Run,
  paths: KeeperPaths,
): Promise<void> {
  const wanted = updates?.snapshots;
  const program = systemProgram(paths);
  const file = systemsFile(paths.etc);
  if (wanted === undefined) {
    if (readOptional(file) === undefined) return;
    const sentence = "Couldn't delete the older systems.";
    await must(run, [program, "prune", "0"], sentence, {
      timeoutMs: 5 * 60_000,
    });
    removeFile(file);
    removeFile(failedFile(paths.etc));
    return;
  }
  await putKeeper(run, paths);
  putFile({ path: file, content: `${wanted}\n`, mode: 0o644 });
  await must(
    run,
    [
      // It stops the agent too, whose data gets a place of its own. So it must not end with the agent.
      ...["systemd-run", "--unit=snakeden-prepare.service", "--wait"],
      ...["--collect", "--quiet", program, "prepare"],
    ],
    'Couldn\'t separate the data from the system. "sudo journalctl -u snakeden-prepare" on the machine shows why.',
    { timeoutMs: 60 * 60_000 },
  );
  await must(
    run,
    [program, "prune", String(wanted)],
    "Couldn't delete the oldest systems.",
    { timeoutMs: 5 * 60_000 },
  );
}

/**
 * Gives the data of apps places of their own before there is any, so that nothing has to stop for it later.
 * On a disk without Btrfs, or with an unusual layout, it only says why not.
 */
export async function separateData(
  run: Run,
  paths: Pick<Paths, "helpers">,
): Promise<void> {
  const reason = await askScript("check", run);
  if (reason !== "") {
    if (reason) console.log(reason);
    return;
  }
  const program = systemProgram(paths);
  putFile({ path: program, content: systemScript, mode: 0o755 });
  await must(
    run,
    [program, "prepare"],
    "Couldn't separate the data from the system.",
    { timeoutMs: 60 * 60_000 },
  );
}
