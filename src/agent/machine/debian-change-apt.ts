import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import {
  header,
  isAsWanted,
  isFree,
  isOurs,
  type Paths,
  putFile,
  readOptional,
  removeFile,
} from "./files.ts";
import { ask, lines, must } from "./programs.ts";
import { MachineProblem } from "./types.ts";

/** Everything that runs apt and dpkg. It never removes a package. */

export type AptOptions = {
  run: Run;
  paths: Pick<Paths, "etc" | "untouched" | "data">;
  /** How long another program may go on installing before this gives up. */
  lockPatienceMs?: number;
  pauseMs?: number;
};

/**
 * One name, so that two never run next to each other. It's a unit of systemd and not a child of the agent,
 * because an update can restart the agent or Docker, and nobody may end dpkg halfway.
 */
const unit = "snakeden-apt.service";
/** What Debian itself runs in the night. */
const nightUnits = ["apt-daily.service", "apt-daily-upgrade.service"];

const keepFiles = ["--force-confdef", "--force-confold"];
const dpkg = ["dpkg", ...keepFiles];
const aptGet = [
  ...["apt-get", "--yes", "--no-remove"],
  ...keepFiles.flatMap((one) => ["-o", `Dpkg::Options::=${one}`]),
  // Somebody can have turned this on, and it would take away kernels.
  ...["-o", "APT::Get::AutomaticRemove=false"],
];

const isLocked = (said: string) =>
  /could not get lock|unable to (acquire|lock)|locked by another process|was already loaded or has a fragment file/i.test(
    said,
  );

export class Apt {
  private refreshedAt = -Infinity;

  constructor(private readonly options: AptOptions) {}

  /**
   * Installs what is missing. Whatever is there stays as it is. For its own parts, SnakeDen takes only what
   * they can't do without.
   */
  async install(names: string[], step: Step, isOwn = false): Promise<void> {
    // A "-" at the end would remove the package.
    const strange = names.find((name) => !/^[a-z0-9][a-z0-9+.-]*$/.test(name));
    if (strange !== undefined || names.some((name) => name.endsWith("-"))) {
      throw new MachineProblem("A name in packages isn't one of a package.");
    }
    const missing = await this.missing(names);
    if (missing.length === 0) return;
    await this.finishEarlier(step);
    const isFresh = performance.now() - this.refreshedAt < 60_000;
    const fresh = isFresh ? undefined : await this.refresh(step);
    const { run } = this.options;
    const known = await ask(run, ["apt-cache", "policy", "--", ...missing]);
    const unknown = missing.filter(
      (name) => !known?.split("\n").includes(`${name}:`),
    );
    if (unknown.length > 0) {
      // apt would take the name for a pattern, and install everything that fits.
      const reason = fresh?.code ? reasonOf(fresh.said, "apt-get") : "";
      throw new MachineProblem(
        `Debian has no package called ${unknown.join(" or ")}. ${isOwn ? "Check the package sources of this machine." : "Check the name in machine.toml."}${reason}`,
      );
    }
    step(`Installing ${missing.join(", ")}`);
    const sentence = `Couldn't install ${missing.join(", ")}.`;
    const { code, said } = await this.call(
      [
        ...aptGet,
        ...(isOwn ? ["--no-install-recommends"] : []),
        ...["install", "--", ...missing],
      ],
      step,
    );
    if (code === 0) return;
    if (removesSome(said)) {
      throw new MachineProblem(
        `${sentence} Debian would remove other packages for it, so nothing was installed.`,
      );
    }
    throw new MachineProblem(`${sentence}${reasonOf(said, "apt-get")}`);
  }

  /** Installs the updates that Debian knows of. It leaves out those that would remove something. */
  async upgrade(step: Step): Promise<void> {
    await this.finishEarlier(step);
    step("Installing the updates of Debian");
    const command = [...aptGet, "--with-new-pkgs", "upgrade"];
    const { code, said } = await this.call(command, step);
    if (code === 0) return;
    if (/^E: (Failed to fetch|Unable to fetch)/m.test(said)) {
      // Debian deletes old versions soon after there are new ones. Nobody has agreed to those yet.
      await this.call(["apt-get", "update"], step);
      throw new MachineProblem(
        `Couldn't download all updates, so nothing was installed.${reasonOf(said, "apt-get")} Look at the updates again.`,
      );
    }
    throw new MachineProblem(
      `Couldn't install the updates.${reasonOf(said, "apt-get")}`,
    );
  }

  /** Whether packages are being installed at this moment, by SnakeDen or by Debian itself. */
  async isBusy(): Promise<boolean> {
    const command = ["systemctl", "show", "--property=ActiveState"];
    const out = await ask(this.options.run, [...command, unit, ...nightUnits]);
    return /^ActiveState=(active|activating|deactivating)$/m.test(out ?? "");
  }

  /** Asks the sources what they have. One that doesn't answer shouldn't be in the way of all others. */
  async refresh(step: Step): Promise<{ code: number; said: string }> {
    step("Getting the list of packages");
    const result = await this.call(["apt-get", "update"], step);
    if (result.code === 0) this.refreshedAt = performance.now();
    else console.error("apt-get update failed:", result.said);
    return result;
  }

  /** Whether one of the sources had a package at the last look. */
  async has(name: string): Promise<boolean> {
    const command = ["apt-cache", "policy", "--", name];
    const policy = await ask(this.options.run, command);
    return /^ {2}Candidate: (?!\(none\))/m.test(policy ?? "");
  }

  missing = (names: string[]) => missingPackages(names, this.options.run);

  /** A power failure or a kill can have ended dpkg in the middle. Without this, apt refuses to work. */
  private async finishEarlier(step: Step): Promise<void> {
    step("Checking the installed packages");
    const sentence = "Couldn't finish an earlier installation of packages.";
    const configure = [...dpkg, "--configure", "-a"];
    await this.call(configure, step);
    // dpkg was ended while it unpacked these, and only their files from Debian can mend that.
    const broken = await this.halfUnpacked();
    if (broken.length > 0) {
      const again = [...aptGet, "--reinstall", "install", "--", ...broken];
      await this.call(again, step);
    }
    const configured = await this.call(configure, step);
    const { code } = await this.call(["apt-get", "check"], step);
    if (configured.code === 0 && code === 0) return;
    // What is missing for some packages has to come first.
    const fixed = await this.call([...aptGet, "--fix-broken", "install"], step);
    if (fixed.code === 0) return;
    throw new MachineProblem(`${sentence}${reasonOf(fixed.said, "apt-get")}`);
  }

  private async halfUnpacked(): Promise<string[]> {
    const out = await ask(this.options.run, [
      ...["dpkg-query", "--show", "--showformat"],
      "${binary:Package}\\t${db:Status-Eflag}\\t${db:Status-Status}\\n",
    ]);
    return lines(out).flatMap((line) => {
      const [name = "", flag, status] = line.split("\t");
      return flag === "reinstreq" || status === "half-installed" ? [name] : [];
    });
  }

  /** Waits while another program installs something, but not forever. */
  private async call(
    command: string[],
    step: Step,
  ): Promise<{ code: number; said: string }> {
    const { lockPatienceMs = 10 * 60_000, pauseMs = 5_000 } = this.options;
    const deadline = performance.now() + lockPatienceMs;
    for (;;) {
      const result = await this.runInUnit(command);
      if (result.code === 0 || !isLocked(result.said)) return result;
      if (performance.now() > deadline) {
        throw new MachineProblem(
          "Another program is still installing packages on this machine. Try again when it's done.",
        );
      }
      step("Waiting until another program has installed its packages");
      await sleep(pauseMs);
    }
  }

  private async runInUnit(command: string[]) {
    const { run, paths } = this.options;
    // A pipe would break when the agent ends, and dpkg with it.
    const log = join(paths.data, "apt.log");
    putFile({ path: log, content: "", mode: 0o600 });
    const environment = {
      DEBIAN_FRONTEND: "noninteractive",
      APT_LISTCHANGES_FRONTEND: "none",
      // Only a restart of the machine makes everything use the new files, and a person decides on that.
      NEEDRESTART_MODE: "l",
      LC_ALL: "C",
    };
    const { code, error } = await run(
      [
        ...["systemd-run", `--unit=${unit}`, "--wait", "--collect", "--quiet"],
        "--description=SnakeDen installs packages of Debian",
        `--property=StandardOutput=append:${log}`,
        `--property=StandardError=append:${log}`,
        // Somebody restarts the machine meanwhile: it waits for the end, and only then ends it.
        ...["--property=KillSignal=SIGCONT", "--property=TimeoutStopSec=5min"],
        ...Object.entries(environment).map(
          ([name, value]) => `--setenv=${name}=${value}`,
        ),
        ...["--", ...command],
      ],
      { timeoutMs: 2 * 60 * 60_000 },
    ).catch((reason: unknown) => {
      console.error(`Lost sight of ${command[0]}:`, reason);
      throw new MachineProblem(
        "Installing packages takes very long. The installation goes on, so look again later.",
      );
    });
    const said = `${readOptional(log) ?? ""}\n${error}`;
    if (code !== 0 && !isLocked(said)) {
      console.error(`${command.join(" ")} ended with ${code}:\n${said}`);
    }
    return { code, said };
  }
}

/** Those of these packages that aren't installed. What a package stands in for counts too. */
export async function missingPackages(
  names: string[],
  run: Run,
): Promise<string[]> {
  const out = await must(
    run,
    [
      ...["dpkg-query", "--show", "--showformat"],
      "${Package}\\t${db:Status-Status}\\t${Provides}\\n",
    ],
    "Couldn't find out which packages are installed.",
  );
  const there = new Set(
    out.split("\n").flatMap((line) => {
      const [name = "", status, provides = ""] = line.split("\t");
      if (status !== "installed") return [];
      const others = provides
        .split(",")
        .map((one) => one.trim().split(/[\s:]/)[0]!);
      return [name, ...others];
    }),
  );
  return [...new Set(names)].filter((name) => !there.has(name));
}

const removesSome = (said: string) =>
  /remove is disabled|need to be removed/i.test(said);

function reasonOf(said: string, program: string): string {
  const all = said.trim().split("\n");
  const reason =
    all.find((line) => /^E: /.test(line))?.slice(3) ??
    all.findLast((line) => line.trim() !== "");
  return reason ? ` ${program} says: ${reason.trim().slice(0, 300)}` : "";
}

// Automatic updates

/** The letters put it after the files of Debian, and the last one counts. */
export const updatesFile = (etc: string) =>
  join(etc, "apt/apt.conf.d/zz-snakeden");

/** Is there when an older system was started. debian-system.sh writes it, so that updates wait for a person. */
export const pausedFile = (etc: string) => `${updatesFile(etc)}-paused`;

/** Whether files of SnakeDen are there, which go on to count when machine.toml doesn't have [updates] any more. */
export const hasUpdatesFile = (etc: string) =>
  [updatesFile(etc), pausedFile(etc)].some((path) =>
    isOurs(readOptional(path) ?? ""),
  );
export const removeUpdatesFiles = (etc: string) =>
  [updatesFile(etc), pausedFile(etc)].forEach(removeFile);

const security = [
  "origin=Debian,codename=${distro_codename},label=Debian-Security",
  "origin=Debian,codename=${distro_codename}-security,label=Debian-Security",
];
const never = [
  "Automatic-Reboot",
  // apt could count a kernel as unused that is the only one that has worked.
  "Remove-Unused-Kernel-Packages",
  "Remove-New-Unused-Dependencies",
  "Remove-Unused-Dependencies",
];
const wantedValues = {
  security: {
    "APT::Periodic::Enable": "1",
    "APT::Periodic::Update-Package-Lists": "1",
    "APT::Periodic::Unattended-Upgrade": "1",
    ...Object.fromEntries(
      never.map((name) => [`Unattended-Upgrade::${name}`, "false"]),
    ),
  },
  off: {
    "APT::Periodic::Unattended-Upgrade": "0",
    "APT::Periodic::Download-Upgradeable-Packages": "0",
  },
} as const;

type Automatic = keyof typeof wantedValues;

export function updatesText(automatic: Automatic): string {
  const values = Object.entries(wantedValues[automatic]).map(
    ([name, value]) => `${name} "${value}";\n`,
  );
  if (automatic === "off") return header + values.join("");
  // apt adds up the lists of all files, so those from before have to go.
  return `${header}${values.join("")}#clear Unattended-Upgrade::Allowed-Origins;
#clear Unattended-Upgrade::Origins-Pattern;
Unattended-Upgrade::Origins-Pattern {
${security.map((one) => `  "${one}";\n`).join("")}};
`;
}

export async function changeUpdates(
  automatic: Automatic,
  apt: Apt,
  { run, paths }: Pick<AptOptions, "run" | "paths">,
  step: Step,
): Promise<void> {
  const path = updatesFile(paths.etc);
  const wanted = { path, content: updatesText(automatic), mode: 0o644 };
  if (!isAsWanted(wanted) && !isFree(path, { ...paths } as Paths)) {
    throw new MachineProblem(
      `Somebody has written ${path}. Move that file away, so that SnakeDen can write it.`,
    );
  }
  if (automatic === "security") {
    await apt.install(["unattended-upgrades"], step);
  }
  removeFile(pausedFile(paths.etc));
  const before = readOptional(path);
  putFile(wanted);
  const settings = await must(
    run,
    ["apt-config", "dump"],
    "Couldn't read the settings of automatic updates.",
  );
  const other = strangeSetting(settings, automatic);
  if (other) {
    if (before === undefined) removeFile(path);
    else putFile({ ...wanted, content: before });
    throw new MachineProblem(
      `Another file of apt counts more than SnakeDen's and sets ${other}. Look into ${join(paths.etc, "apt/apt.conf")} and ${join(paths.etc, "apt/apt.conf.d")}, and remove it there.`,
    );
  }
  if (automatic === "off") return;
  await must(
    run,
    [
      ...["systemctl", "enable", "--now"],
      ...["apt-daily.timer", "apt-daily-upgrade.timer"],
    ],
    "Couldn't turn on the timers of apt.",
  );
}

/** The first setting that isn't as it should be. */
export function strangeSetting(
  dump: string,
  automatic: Automatic,
): string | undefined {
  const rows = dump.split("\n").flatMap((line) => {
    const [, name, value] = /^(\S+) "(.*)";$/.exec(line) ?? [];
    return name ? [{ name, value: value! }] : [];
  });
  for (const [name, value] of Object.entries(wantedValues[automatic])) {
    if (rows.findLast((row) => row.name === name)?.value !== value) return name;
  }
  if (automatic === "off") return undefined;
  const origins = rows.filter(
    ({ name, value }) =>
      /^Unattended-Upgrade::(Origins-Pattern|Allowed-Origins)::/.test(name) &&
      value !== "",
  );
  const isRight =
    origins.length === security.length &&
    origins.every(({ value }) => security.includes(value));
  return isRight ? undefined : "Unattended-Upgrade::Origins-Pattern";
}
