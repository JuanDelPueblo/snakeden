import { existsSync } from "node:fs";
import { join } from "node:path";
import { portText } from "../../config/ports.ts";
import { type Firewall, visitorsOf } from "../apps/firewall.ts";
import { Queue } from "../apps/queue.ts";
import { AppProblem } from "../apps/types.ts";
import type { Run } from "../run.ts";
import { readJson, writeSafely } from "../store.ts";
import type { DebianWant } from "./debian-types.ts";
import {
  header,
  inOneLine,
  isFree,
  type Paths,
  putFile,
  readOptional,
  removeFile,
} from "./files.ts";
import { openShares } from "./ports.ts";
import { ask, must } from "./programs.ts";
import { MachineProblem } from "./types.ts";

export const hostTable = "inet snakeden_host";
export const hostRulesFile = (etc: string) =>
  join(etc, "nftables.d/snakeden-host.nft");
/** What apps have open. The other file reads it, and it changes with every app. */
export const appRulesFile = (etc: string) =>
  join(etc, "nftables.d/snakeden-host-apps.nft");

/**
 * Networks inside of this machine: those of Docker, and those that Incus, LXD, LXC, libvirt and Podman
 * make. Containers and VMs there could reach the machine before, for example to look up names.
 */
const inside = [
  ...["docker0", "br-*", "incusbr*", "lxdbr*", "lxcbr*", "virbr*", "podman*"],
];
export const isInsideName = (name: string) =>
  inside.some((one) =>
    one.endsWith("*") ? name.startsWith(one.slice(0, -1)) : name === one,
  );

const acceptInside = (names: string[]) =>
  names.map((name) => `    iifname "${name}" accept\n`).join("");

/**
 * The whole file, which follows from machine.toml and the two other values alone.
 *
 * It closes what comes from outside in two places. What a program of the machine takes arrives at "input":
 * that is also so for a container in the network of the machine, and for what Docker answers with a program
 * of its own, for example over IPv6. What Docker publishes gets the address of the container first, and
 * then arrives at "forward". Both ask for the port that the visitor has used.
 */
export function hostRules(
  want: Pick<DebianWant, "ports" | "shares" | "exports" | "network">,
  {
    sshPorts,
    tailscalePort,
    etc = "/etc",
  }: { sshPorts: number[]; tailscalePort: number | undefined; etc?: string },
): string {
  const ssh = [...new Set(sshPorts)].sort((a, b) => a - b);
  const shares = openShares(want).map(({ rule }) =>
    inOneLine(`    ${rule} accept`),
  );
  const open = [...new Set(want.ports.map(portText))].map((text) => {
    const [number, protocol] = text.split("/");
    return inOneLine(
      `    meta l4proto ${protocol} ct original proto-dst ${number} accept`,
    );
  });
  return `${header}# The first two lines make room for the new rules, also when there were none.
table ${hostTable}
delete table ${hostTable}
table ${hostTable} {
  chain apps {
  }
  chain open {
${open.map((one) => `${one}\n`).join("")}    jump apps
  }
  chain input {
    type filter hook input priority filter; policy drop;
    iifname "lo" accept
    iifname "tailscale0" accept
    ct state established,related accept
    icmpv6 type { nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert } ip6 hoplimit 255 accept
    ct state invalid drop
${acceptInside(inside)}    icmp type { echo-request, destination-unreachable, time-exceeded, parameter-problem } accept
    icmpv6 type { echo-request, destination-unreachable, packet-too-big, time-exceeded, parameter-problem } accept
    icmpv6 type mld-listener-query ip6 saddr fe80::/10 accept
    udp sport 67 udp dport 68 accept
    ip6 saddr fe80::/10 udp dport 546 accept
${tailscalePort === undefined ? "" : `    udp dport ${tailscalePort} accept\n`}${ssh.length > 0 ? `    tcp dport { ${ssh.join(", ")} } accept\n` : ""}${shares.map((one) => `${one}\n`).join("")}    jump open
  }
  chain forward {
    type filter hook forward priority filter - 10; policy accept;
    ct state established,related accept
    iifname "lo" accept
    iifname "tailscale0" accept
${acceptInside(inside)}    ct status dnat jump open
    ct status dnat drop
  }
}
# What apps open. With the brackets, nft goes on when the file isn't there.
include "${join(etc, "nftables.d/snakeden-host-app[s].nft")}"
`;
}

/** Tailscale's own port, unless it takes another one at each start. */
export function readTailscalePort(etc: string): number | undefined {
  const text = readOptional(join(etc, "default/tailscaled")) ?? "";
  const port = /^\s*PORT=["']?(\d{1,5})/m.exec(text)?.[1];
  return port === undefined ? 41641 : Number(port) || undefined;
}

export const firewallUnitName = "snakeden-host-firewall.service";
export const firewallUnit = (etc = "/etc") => `[Unit]
Description=Closed ports of this machine, as its machine.toml says
ConditionPathExists=${hostRulesFile(etc)}
DefaultDependencies=no
# This one empties the whole firewall when it starts.
After=local-fs.target nftables.service
Wants=network-pre.target
Before=network-pre.target shutdown.target
Conflicts=shutdown.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft --file ${hostRulesFile(etc)}

[Install]
WantedBy=sysinit.target
`;

/** Makes the kernel do what the file says. Other tables stay as they are. */
export async function loadHostRules(run: Run, etc: string): Promise<void> {
  const path = hostRulesFile(etc);
  if (existsSync(path)) {
    await must(
      run,
      ["nft", "--file", path],
      "The firewall doesn't take the new rules.",
    );
    // Somebody can have taken the change back in the same moment.
    if (existsSync(path)) return;
  }
  const table = hostTable.split(" ");
  const isThere = await ask(run, ["nft", "list", "table", ...table]);
  if (isThere === undefined) return;
  await must(
    run,
    ["nft", "delete", "table", ...table],
    "Couldn't open the firewall again.",
  );
}

/** Says why the file can't be written, before anything has changed. */
export async function checkHostRules(
  rules: string,
  run: Run,
  paths: Paths,
): Promise<void> {
  const path = hostRulesFile(paths.etc);
  if (!isFree(path, paths)) {
    throw new MachineProblem(
      `Somebody has written ${path}. Move that file away, so that SnakeDen can write it.`,
    );
  }
  await must(
    run,
    ["nft", "--check", "--file", "-"],
    "The firewall doesn't take the new rules, so it stays as it was.",
    { input: rules },
  );
  for (const family of ["-4", "-6"]) {
    const command = ["ip", "-json", family, "route", "show", "default"];
    const out = await ask(run, command);
    const routes = JSON.parse(out?.trim() || "[]") as { dev?: string }[];
    const open = routes.find(({ dev }) => dev && isInsideName(dev))?.dev;
    if (open) {
      throw new MachineProblem(
        `The network card ${open} has a name like those of Docker, so SnakeDen can't close it. Give it another name.`,
      );
    }
  }
}

export const hostRulesWanted = (rules: string, etc: string) => ({
  path: hostRulesFile(etc),
  content: rules,
  mode: 0o644,
});
// What apps have open

const isOpenApps = (value: unknown): Record<string, string[]> =>
  value as Record<string, string[]>;

/**
 * Remembers what each app may take from outside, and lets that in while the firewall of the machine is
 * closed. The agent tells this for every app at each of its starts.
 */
export class AppOpenings {
  private readonly path: string;
  private readonly changes = new Queue();

  constructor(
    private readonly run: Run,
    private readonly paths: Pick<Paths, "etc" | "data">,
  ) {
    this.path = join(paths.data, "open-apps.json");
  }

  /** The same firewall for apps as before, which now opens this one too. */
  around = (inner: Firewall): Firewall => ({
    ...(inner.load && { load: () => inner.load!() }),
    allow: async (app, rights) => {
      const rules = [...new Set(rights.openings.map(visitorsOf))];
      const isLess = (this.read()[app] ?? []).some(
        (rule) => !rules.includes(rule),
      );
      // First what closes something, whichever of the two that is.
      if (isLess) await this.set(app, rules);
      await inner.allow(app, rights);
      await this.set(app, rules);
    },
  });

  /** Writes the file that the rules of the machine read. */
  write(): void {
    const rules = Object.entries(this.read())
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .flatMap(([app, all]) => [
        `# ${app}`,
        ...all.map((rule) => `add rule ${hostTable} apps ${rule} accept`),
      ])
      .map((line) => `${inOneLine(line)}\n`);
    putFile({
      path: appRulesFile(this.paths.etc),
      content: header + rules.join(""),
      mode: 0o644,
    });
  }

  /**
   * Removes that file once the rules of the machine are gone for good. While that is on trial, the file
   * stays and follows the apps, or an undo would close their ports.
   */
  tidy(): void {
    const { etc } = this.paths;
    if (!existsSync(hostRulesFile(etc))) removeFile(appRulesFile(etc));
  }

  private read = () => readJson(this.path, isOpenApps) ?? {};

  private set(app: string, rules: string[]): Promise<void> {
    return this.changes.run(async () => {
      const before = this.read();
      if (JSON.stringify(before[app] ?? []) === JSON.stringify(rules)) return;
      const { [app]: _, ...others } = before;
      const save = (all: Record<string, string[]>) =>
        writeSafely(this.path, JSON.stringify(all));
      save(rules.length > 0 ? { ...others, [app]: rules } : others);
      const { etc } = this.paths;
      const isClosed = () => existsSync(hostRulesFile(etc));
      if (!isClosed() && !existsSync(appRulesFile(etc))) return;
      try {
        this.write();
        if (isClosed()) await loadHostRules(this.run, etc);
      } catch (error) {
        // The file must not say something that the firewall doesn't do.
        save(before);
        this.write();
        console.error("Couldn't change the firewall:", error);
        throw new AppProblem(
          "The firewall of this machine doesn't take the ports of this app.",
        );
      }
    });
  }
}

// SSH

/**
 * The ports that SSH can be reached at: those that sshd or systemd listens on now, and those that it will
 * listen on after its next start. `run` waits, because the rules are compared without a pause in between.
 */
export function readSshPorts(
  run: (command: string[]) => string | undefined,
): number[] {
  const socket = run([
    ...["systemctl", "show", "ssh.socket", "sshd.socket"],
    "--property=ActiveState,Listen",
  ]);
  const sockets = (socket ?? "")
    .split("\n\n")
    .filter((one) => /^ActiveState=active$/m.test(one))
    .flatMap((one) =>
      [...one.matchAll(/^Listen=(\S+) \(Stream\)$/gm)].map(([, at]) => at!),
    );
  const listening = (run(["ss", "-Hltnp"]) ?? "")
    .split("\n")
    // "sshd-session" is somebody who passes on a port over SSH.
    .filter((line) => line.includes('(("sshd",'))
    .map((line) => line.trim().split(/\s+/)[3] ?? "");
  const settings = run(["/usr/sbin/sshd", "-T"]) ?? "";
  // With a socket, systemd listens and this doesn't count.
  const later =
    sockets.length > 0
      ? []
      : [...settings.matchAll(/^listenaddress (\S+)$/gm)].map(([, at]) => at!);
  const ports = [...sockets, ...listening, ...later]
    .map((at) => Number(/(?:^|:)(\d+)$/.exec(at)?.[1]))
    .filter((port) => port > 0 && port < 65536);
  return [...new Set(ports)].sort((a, b) => a - b);
}
