import { join } from "node:path";
import { portText } from "../../config/ports.ts";
import { isMissing } from "../disks.ts";
import type { Run } from "../run.ts";
import { hasUpdatesFile, pausedFile } from "./debian-change-apt.ts";
import type { DebianChanger, DebianWant } from "./debian-types.ts";
import { isOurs, type Paths, readOptional } from "./files.ts";
import type { Found } from "./plan.ts";
import { openShares } from "./ports.ts";
import { must } from "./programs.ts";
import { MachineProblem } from "./types.ts";

// Compares a machine with its own Debian with machine.toml. Nothing here changes anything, not even a
// file that a program could make anew at any time.

/** What somebody has to do after a change that could lock them out. */
export const mustKeep =
  "Sign in again after this and keep the changes, or they're undone.";

export async function lookAtPackages(
  { packages = [] }: DebianWant,
  run: Run,
): Promise<Found> {
  const found: Found = { changes: [], problems: [] };
  if (packages.length === 0) return found;
  const states = await readPackages(run);
  for (const name of packages) {
    const state = states.get(name);
    if (state === "installed") continue;
    found.changes.push({
      title: `Install the package ${name}`,
      ...(state === "broken" && {
        details: ["Only a part of it is installed."],
      }),
    });
  }
  return found;
}

/** Which packages are there. What a package stands in for counts too, such as "mail-transport-agent". */
async function readPackages(
  run: Run,
): Promise<Map<string, "installed" | "broken">> {
  const out = await must(
    run,
    [
      ...["dpkg-query", "--show", "--showformat"],
      "${Package}\\t${db:Status-Status}\\t${Provides}\\n",
    ],
    "Couldn't find out which packages are installed.",
  );
  const states = new Map<string, "installed" | "broken">();
  for (const line of out.split("\n")) {
    const [name = "", status, provides = ""] = line.split("\t");
    if (!name || status === "not-installed" || status === "config-files") {
      continue;
    }
    // The package can be there for two architectures, and one of them is enough.
    const isInstalled = status === "installed";
    if (!isInstalled && states.has(name)) continue;
    states.set(name, isInstalled ? "installed" : "broken");
    if (!isInstalled) continue;
    for (const one of provides.split(",")) {
      const [other = ""] = one.trim().split(/[\s:]/);
      if (other) states.set(other, "installed");
    }
  }
  return states;
}

const timers = ["apt-daily.timer", "apt-daily-upgrade.timer"];

export async function lookAtUpdates(
  { updates }: DebianWant,
  run: Run,
  { etc }: Pick<Paths, "etc">,
  canChange: boolean,
): Promise<Found> {
  const found: Found = { changes: [], problems: [] };
  if (!updates) {
    if (canChange && hasUpdatesFile(etc)) {
      found.changes.push({
        title: "Remove SnakeDen's settings for automatic updates",
        details: [
          "machine.toml has no [updates] any more. Debian's own settings count again then.",
        ],
      });
    }
    return found;
  }
  const [settings, states, packages] = await Promise.all([
    must(
      run,
      ["apt-config", "dump"],
      "Couldn't read the settings of automatic updates.",
    ),
    must(
      run,
      ["systemctl", "show", "--property=ActiveState,UnitFileState", ...timers],
      "Couldn't find out when Debian looks for updates.",
    ),
    readPackages(run),
  ]);
  /** The last one counts, as in apt itself. */
  const valueOf = (name: string) =>
    settings
      .split("\n")
      .findLast((line) => line.startsWith(`${name} "`))
      ?.slice(name.length + 2, -2);
  const isOn = (name: string) =>
    !["", "0"].includes(valueOf(`APT::Periodic::${name}`) ?? "");
  const runs = states
    .trim()
    .split("\n\n")
    .every(
      (one) =>
        /^ActiveState=active$/m.test(one) &&
        /^UnitFileState=enabled$/m.test(one),
    );
  const installs =
    packages.get("unattended-upgrades") === "installed" &&
    isOn("Unattended-Upgrade") &&
    // Only this one is on when nobody says anything.
    valueOf("APT::Periodic::Enable") !== "0";
  if (updates.automatic === "off") {
    if (installs && runs) {
      found.changes.push({
        title: "Turn off automatic updates",
        details: ["Debian installs updates by itself now."],
      });
    }
    return found;
  }
  const missing = [
    readOptional(pausedFile(etc)) !== undefined &&
      "They're paused, because an older system was started.",
    packages.get("unattended-upgrades") !== "installed" &&
      "The package unattended-upgrades isn't installed.",
    !(isOn("Update-Package-Lists") && valueOf("APT::Periodic::Enable") !== "0")
      ? "Debian doesn't look for updates by itself."
      : !isOn("Unattended-Upgrade") &&
        "Debian doesn't install updates by itself.",
    packages.get("unattended-upgrades") === "installed" &&
      !takesSecurity(settings) &&
      "Security updates are left out.",
    !runs && "The timers of apt are off.",
  ].filter((one) => one !== false);
  if (missing.length > 0) {
    found.changes.push({
      title: "Turn on automatic security updates",
      details: missing,
    });
  }
  return found;
}

/** The two ways to name them in the settings of unattended-upgrades. Others can be there as well. */
const takesSecurity = (settings: string) =>
  settings
    .split("\n")
    .some(
      (line) =>
        /^Unattended-Upgrade::(Origins-Pattern|Allowed-Origins):: "/.test(
          line,
        ) && /-security\b/i.test(line),
    );

const table = "inet snakeden_host";
/** The rules that SnakeDen writes, which Debian loads at the start. */
export const hostFirewallFile = (etc: string) =>
  join(etc, "nftables.d/snakeden-host.nft");

export async function lookAtFirewall(
  want: DebianWant,
  run: Run,
  paths: Pick<Paths, "etc">,
  changer?: Pick<DebianChanger, "firewallRules">,
): Promise<Found> {
  const { firewall, ports } = want;
  if (!firewall) {
    // Debian loads it at each start, so it would go on without anybody knowing why.
    const isLeft =
      changer !== undefined &&
      isOurs(readOptional(hostFirewallFile(paths.etc)) ?? "");
    const problems =
      ports.length > 0
        ? [
            "ports in machine.toml does nothing here without [firewall]. Add [firewall], or remove ports.",
          ]
        : [];
    const removal = {
      title: "Remove the firewall rules of SnakeDen",
      details: [
        "machine.toml has no [firewall] any more, but its rules still close incoming ports.",
      ],
      warning: `Everything that listens on this machine can be reached from outside then. ${mustKeep}`,
    };
    return { changes: isLeft ? [removal] : [], problems };
  }
  const loaded = await readTable(run);
  const wanted = changer?.firewallRules(want);
  if (loaded !== undefined) {
    if (wanted === undefined) return { changes: [], problems: [] };
    const file = readOptional(hostFirewallFile(paths.etc)) ?? "";
    const isSaved = rulesIn(file) === rulesIn(wanted);
    const normal = await normalOf(wanted, run);
    // Without a way to compare it, the file alone counts.
    const isLoaded = normal === undefined || normal === loaded;
    if (isSaved && isLoaded) return { changes: [], problems: [] };
  }
  return {
    changes: [
      {
        title:
          loaded === undefined
            ? "Close incoming ports"
            : "Change the firewall rules",
        details: [
          "SSH, Tailscale and the ports of apps stay open.",
          "Every other port closes, also those of containers that SnakeDen hasn't started.",
          ...ports.map((port) => `${portText(port)} stays open for everybody.`),
          ...openShares(want).map(({ text }) => `Also open: ${text}`),
        ],
        ...(changer && { warning: mustKeep }),
        ...(wanted !== undefined && { exact: wanted }),
      },
    ],
    problems: [],
  };
}

/** What the kernel has now. Undefined when the table isn't there. */
async function readTable(run: Run): Promise<string | undefined> {
  const command = ["nft", "--stateless", "list", "table", ...table.split(" ")];
  const sentence = "Couldn't read the firewall.";
  let result: Awaited<ReturnType<Run>>;
  try {
    result = await run(command);
  } catch (error) {
    // Without the program, nobody has loaded anything.
    if (isMissing(error)) return undefined;
    console.error("Couldn't run nft:", error);
    throw new MachineProblem(`${sentence} nft took too long.`);
  }
  const { code, out, error } = result;
  if (code === 0) return out.trim();
  if (error.includes("No such file or directory")) return undefined;
  const reason = error.trim().split("\n")[0]?.slice(0, 300);
  throw new MachineProblem(`${sentence} nft says: ${reason}`);
}

/**
 * How nft itself writes these rules, because it lists them in other words than those of a file. It loads
 * them into a network that is empty and ends with the command, so the firewall of the machine stays as it
 * is. Undefined where Linux doesn't allow such a network.
 */
async function normalOf(rules: string, run: Run): Promise<string | undefined> {
  const { code, out, error } = await run(
    [
      ...["unshare", "--net", "sh", "-c"],
      `nft --file - && nft --stateless list table ${table}`,
    ],
    { input: rules },
  ).catch((reason: unknown) => ({ code: -1, out: "", error: String(reason) }));
  if (code === 0) return out.trim();
  console.error("Couldn't compare the rules of the firewall:", error);
  return undefined;
}

/** Without comments and empty lines. */
const rulesIn = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .join("\n");
