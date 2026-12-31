import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import { isVersion6 } from "../../config/addresses.ts";
import {
  header,
  inOneLine,
  isAsWanted,
  isOurs,
  type Paths,
  putFile,
  readOptional,
  removeFile,
} from "./files.ts";
import type { Memory } from "./memory.ts";
import { ask, lines, must } from "./programs.ts";
import { type Findings, MachineProblem } from "./types.ts";

export type Network = NonNullable<Machine["network"]>;

export type NetworkOptions = {
  /**
   * Makes a new connection to the den, and says whether it has answered. On the machine that the den
   * itself runs on, the den always answers, so there it has to ask something outside of the machine.
   */
  reachDen: () => Promise<boolean>;
  /** How long the den may be away before the old settings come back. */
  patienceMs?: number;
  /** After this time, NetworkManager goes back by itself, even when the agent is gone. */
  trialSeconds?: number;
  pauseMs?: number;
};

// What NetworkManager reads

type Profile = { name: string; uuid: string; content: string };
const mainName = "snakeden-lan";
const portName = "snakeden-lan-port";
const extension = ".nmconnection";

/**
 * The profiles for NetworkManager. The one that is used first holds the address, the other one connects
 * the network card to the bridge.
 */
export function networkProfiles(network: Network, card: string): Profile[] {
  const { address, gateway, dns, bridge, nicOffload } = network;
  const is6 = isVersion6(address);
  const servers = (wants6: boolean) => {
    const list = dns.filter((one) => isVersion6(one) === wants6);
    return list.length > 0 ? [`dns=${list.join(";")};`] : [];
  };
  const fixed = ["method=manual", `address1=${address}`, `gateway=${gateway}`];
  const addresses = [
    "[ipv4]",
    ...(is6 ? ["method=auto"] : fixed),
    ...servers(false),
    "",
    "[ipv6]",
    ...(is6 ? fixed : ["method=auto"]),
    ...servers(true),
  ];
  const ethernet = [
    "[ethernet]",
    `mac-address=${card.toUpperCase()}`,
    "",
    // What makes some cards of Intel hang.
    ...(nicOffload
      ? []
      : [
          "[ethtool]",
          ...["feature-tso=false", "feature-gso=false", "feature-gro=false"],
          "",
        ]),
  ];
  const connection = (name: string, type: string) => [
    "[connection]",
    `id=${name}`,
    `type=${type}`,
    // Before those that the installation or a person has made. They stay as they are.
    "autoconnect-priority=100",
  ];
  if (!bridge) {
    return [
      profile(mainName, [
        ...connection(mainName, "ethernet"),
        "",
        ...ethernet,
        ...addresses,
      ]),
    ];
  }
  const main = profile(mainName, [
    ...connection(mainName, "bridge"),
    `interface-name=${bridge}`,
    // The card comes along.
    "autoconnect-ports=1",
    "",
    "[bridge]",
    // The router and others know the machine by the address of its card.
    `mac-address=${card.toUpperCase()}`,
    "stp=false",
    "",
    ...addresses,
  ]);
  const port = profile(portName, [
    ...connection(portName, "ethernet"),
    `controller=${main.uuid}`,
    "port-type=bridge",
    "",
    ...ethernet,
  ]);
  return [main, port];
}

/** The number comes from the content, so other settings are another profile and never mix with the old. */
function profile(name: string, rows: string[]): Profile {
  const hash = createHash("sha256").update(rows.join("\n")).digest("hex");
  const uuid = hash
    .slice(0, 32)
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, "$1-$2-8$3-8$4-$5");
  const [first = "", ...rest] = rows.map(inOneLine);
  const content = [first, `uuid=${uuid}`, ...rest].join("\n").trimEnd();
  return { name, uuid, content: `${header}${content}\n` };
}

const folderOf = (base: string) =>
  join(base, "NetworkManager/system-connections");
/** Everything there is gone after a restart, and counts more than /etc until then. */
const trialFolder = ({ run }: Paths) => folderOf(run);
export const lastingFolder = ({ etc }: Paths) => folderOf(etc);
/** Other settings are other files, so the old ones stay complete until the new ones are. */
export const fileName = ({ name, uuid }: Profile) =>
  `${name}-${uuid.slice(0, 8)}${extension}`;
export const fileOf = (folder: string, profile: Profile) => ({
  path: join(folder, fileName(profile)),
  content: profile.content,
  // NetworkManager ignores a file that others can read.
  mode: 0o600,
});
export const ownFiles = (folder: string) =>
  (existsSync(folder) ? readdirSync(folder) : []).filter(
    (file) =>
      file.endsWith(extension) &&
      isOurs(readOptional(join(folder, file)) ?? ""),
  );

// The network card

type Link = {
  ifname: string;
  address?: string;
  permaddr?: string;
  link_type?: string;
  master?: string;
  linkinfo?: { info_kind?: string };
};

const addressOf = ({ permaddr, address }: Link) =>
  (permaddr ?? address ?? "").toLowerCase();

async function readJson<T>(run: Run, command: string[]): Promise<T[]> {
  const out = await ask(run, command);
  return out ? (JSON.parse(out) as T[]) : [];
}

const readLinks = (run: Run) =>
  readJson<Link>(run, ["ip", "-json", "-details", "link", "show"]);

/** The way out of the network of the machine that is used now. */
export async function readRoute({ address }: Network, run: Run) {
  const family = isVersion6(address) ? "-6" : "-4";
  const routes = await readJson<{
    dev: string;
    gateway?: string;
    metric?: number;
  }>(run, ["ip", "-json", family, "route", "show", "default"]);
  return routes.toSorted((a, b) => (a.metric ?? 0) - (b.metric ?? 0))[0];
}

/** The card that the machine is connected with now: the remembered one, else that of the route out. */
export async function findCard(
  network: Network,
  remembered: string | undefined,
  run: Run,
  paths: Paths,
): Promise<{ address: string; name: string } | undefined> {
  const cards = (await readLinks(run)).filter(
    (link) =>
      link.link_type === "ether" &&
      // Bridges and all others that Linux makes up have a kind.
      !link.linkinfo?.info_kind &&
      !existsSync(join(paths.sys, "class/net", link.ifname, "wireless")),
  );
  const found = (card: Link) => ({
    address: addressOf(card),
    name: card.ifname,
  });
  const known = cards.find((card) => addressOf(card) === remembered);
  if (known) return found(known);
  const route = await readRoute(network, run);
  const behind = cards.filter(
    ({ ifname, master }) => ifname === route?.dev || master === route?.dev,
  );
  const [card, second] = behind;
  return card && !second ? found(card) : undefined;
}

type Port = { name: string; bridge: string };

/** Everything else on the bridge that the card is connected to, such as VMs. */
async function readPorts(card: string, run: Run): Promise<Port[]> {
  const links = await readLinks(run);
  const bridge = links.find(
    (link) => addressOf(link) === card && !link.linkinfo?.info_kind,
  )?.master;
  if (!bridge) return [];
  return links
    .filter((link) => link.master === bridge && addressOf(link) !== card)
    .map(({ ifname }) => ({ name: ifname, bridge }));
}

/**
 * Connects VMs to the bridge again. NetworkManager takes everything off a bridge that isn't its own when
 * it sets the bridge up, some moments after it was told to.
 */
async function connectPorts(
  ports: Port[],
  run: Run,
  pauseMs: number,
): Promise<void> {
  if (ports.length === 0) return;
  for (let quiet = 0, tries = 0; quiet < 3 && tries < 20; tries++) {
    if (tries > 0) await sleep(Math.min(pauseMs, 1_000));
    const links = await readLinks(run);
    const has = (name: string) => links.some(({ ifname }) => ifname === name);
    const loose = ports.filter(
      ({ name, bridge }) =>
        has(name) &&
        links.find(({ ifname }) => ifname === name)!.master !== bridge,
    );
    for (const { name, bridge } of loose) {
      if (!has(bridge)) continue;
      await ask(run, ["ip", "link", "set", "dev", name, "master", bridge]);
    }
    quiet = loose.length === 0 ? quiet + 1 : 0;
  }
}

// Comparing

export const isActive = async (profiles: Profile[], run: Run) => {
  const command = ["nmcli", "--terse", "--get-values", "UUID"];
  const out = await ask(run, [...command, "connection", "show", "--active"]);
  const active = lines(out);
  return profiles.every(({ uuid }) => active.includes(uuid));
};

export const networkTitle = "Change the network";
export const networkDetails = ({
  address,
  gateway,
  dns,
  bridge,
  nicOffload,
}: Network) => [
  `The address is ${address}, and the router ${gateway}.`,
  ...(dns.length > 0 ? [`Names are looked up at ${dns.join(", ")}.`] : []),
  ...(bridge ? [`VMs connect to the bridge ${bridge}.`] : []),
  ...(nicOffload ? [] : ["The network card leaves packets as they are."]),
];

export async function lookAtNetwork(
  { network }: Pick<Machine, "network">,
  run: Run,
  memory: Memory,
  paths: Paths,
  options: NetworkOptions,
): Promise<Findings> {
  const found: Findings = { changes: [], problems: [] };
  if (!network) return found;
  const card = (await findCard(network, memory.read().card, run, paths))
    ?.address;
  if (!card) {
    found.problems.push(
      "Couldn't find the network card that leads to the router, so the network stays as it is.",
    );
    return found;
  }
  const profiles = networkProfiles(network, card);
  const folder = lastingFolder(paths);
  const isWritten =
    ownFiles(folder).length === profiles.length &&
    profiles.every((one) => isAsWanted(fileOf(folder, one)));
  if (isWritten && (await isActive(profiles, run))) return found;
  found.changes.push({
    title: networkTitle,
    details: networkDetails(network),
    warning:
      "The machine is away for a moment. If it can't reach SnakeDen afterwards, the old settings come back by themselves.",
    exact: profiles,
    needsPerson: true,
    make: (step) =>
      tryNetwork(network, card, run, memory, paths, options, step),
  });
  return found;
}

// Changing

const manager = [
  ...["org.freedesktop.NetworkManager", "/org/freedesktop/NetworkManager"],
  "org.freedesktop.NetworkManager",
];
const busctl = ["busctl", "--system", "--json=short", "call", ...manager];
/** Deletes older checkpoints, and at going back also the profiles and devices that came after it. */
const checkpointFlags = 1 | 2 | 4;

async function createCheckpoint(run: Run, seconds: number): Promise<string> {
  const sentence = "Couldn't remember the network as it is, so it stays so.";
  const out = await must(
    run,
    [
      ...[...busctl, "CheckpointCreate", "aouu", "0"],
      ...[String(seconds), String(checkpointFlags)],
    ],
    sentence,
  );
  const [path] = (JSON.parse(out) as { data: unknown[] }).data;
  if (typeof path !== "string") throw new MachineProblem(sentence);
  return path;
}

/**
 * Uses new settings until the den has answered over them, and only then writes them to the disk. In
 * every other case the old ones come back: NetworkManager does that after some minutes without the
 * agent, and after a restart of the machine nothing of the new ones is left.
 */
async function tryNetwork(
  network: Network,
  card: string,
  run: Run,
  memory: Memory,
  paths: Paths,
  {
    reachDen,
    patienceMs = 120_000,
    trialSeconds = 300,
    pauseMs = 3_000,
  }: NetworkOptions,
  step: Step,
): Promise<void> {
  const profiles = networkProfiles(network, card);
  const { bridge, gateway } = network;
  const ports = await readPorts(card, run);
  const oldGateway = (await readRoute(network, run))?.gateway;
  const answers = (address: string) => doesAnswer(address, run);
  // Not every router answers. One that never did says nothing about the new settings.
  const isRouterTalking =
    oldGateway !== undefined && (await answers(oldGateway));
  // The one that needs the other comes first. Without the other, NetworkManager leaves it alone.
  const files = profiles.map(fileName).toReversed();
  const trial = { card, files, ports };
  // First, so that a kill in between leaves something to clean up.
  memory.update({ trial: { phase: "trying", ...trial } });
  const checkpoint = await createCheckpoint(run, trialSeconds).catch(
    (error: unknown) => {
      memory.update({ trial: undefined });
      throw error;
    },
  );
  memory.update({ trial: { phase: "trying", checkpoint, ...trial } });
  try {
    const drafts = profiles.map((one) => fileOf(trialFolder(paths), one));
    drafts.forEach(putFile);
    const sentence = "The network doesn't work with the new settings.";
    await must(
      run,
      ["nmcli", "connection", "load", ...drafts.map(({ path }) => path)],
      sentence,
    );
    await activate(profiles, run, sentence);
    if (bridge) {
      const moved = ports.map(({ name }) => ({ name, bridge }));
      await connectPorts(moved, run, pauseMs);
    }
    // Docker drops the packets of VMs on a bridge that it hasn't been told about.
    await ask(run, paths.letBridgeThrough);
    step("Waiting until SnakeDen answers");
    const deadline = performance.now() + patienceMs;
    for (;;) {
      const hasDen = await reachDen().catch(() => false);
      // A den on this machine could answer without any network.
      if (hasDen && (!isRouterTalking || (await answers(gateway)))) break;
      if (performance.now() > deadline) {
        throw new MachineProblem(
          hasDen
            ? `The router ${gateway} doesn't answer with the new settings.`
            : "SnakeDen can't be reached with the new settings.",
        );
      }
      await sleep(pauseMs);
    }
    // Refused when NetworkManager has gone back in the meantime. Then the den was reached over the old ones.
    await must(
      run,
      [...busctl, "CheckpointDestroy", "o", checkpoint],
      "The new settings took too long to work.",
    );
  } catch (error) {
    step("Going back to the old network settings");
    await goBack(run, memory, paths, pauseMs);
    const reason =
      error instanceof MachineProblem
        ? error.message
        : "Couldn't change the network.";
    if (!(error instanceof MachineProblem)) console.error(reason, error);
    throw new MachineProblem(`${reason} The old settings are back.`);
  }
  memory.update({ trial: { phase: "proven", ...trial } });
  await keep(run, memory, paths);
}

/**
 * The bridge comes first. When the card is told to connect to it, NetworkManager doesn't let it take the
 * place of a bridge with the same name that is there from before.
 */
async function activate(profiles: Profile[], run: Run, sentence: string) {
  for (const { uuid } of profiles) {
    await must(
      run,
      ["nmcli", "--wait", "60", "connection", "up", "uuid", uuid],
      sentence,
      { timeoutMs: 90_000 },
    );
  }
}

export async function doesAnswer(address: string, run: Run): Promise<boolean> {
  const command = ["ping", "-c", "1", "-W", "2", address];
  return (await ask(run, command)) !== undefined;
}

async function goBack(
  run: Run,
  memory: Memory,
  paths: Paths,
  pauseMs: number,
): Promise<void> {
  const { trial } = memory.read();
  if (!trial) return;
  // NetworkManager may have done it already, or have forgotten it with a restart.
  if (trial.checkpoint) {
    await ask(run, [...busctl, "CheckpointRollback", "o", trial.checkpoint]);
  }
  for (const file of trial.files) {
    removeFile(join(trialFolder(paths), file));
    removeFile(join(lastingFolder(paths), file));
  }
  await ask(run, ["nmcli", "connection", "reload"]);
  await connectPorts(trial.ports, run, pauseMs);
  memory.update({ trial: undefined });
}

/** Writes the settings that have worked to the disk, and then takes away the old ones. */
async function keep(run: Run, memory: Memory, paths: Paths): Promise<void> {
  const { trial } = memory.read();
  if (!trial) return;
  const folder = lastingFolder(paths);
  for (const file of trial.files) {
    const content = readOptional(join(trialFolder(paths), file));
    if (content) putFile({ path: join(folder, file), content, mode: 0o600 });
  }
  for (const file of ownFiles(folder)) {
    if (!trial.files.includes(file)) removeFile(join(folder, file));
  }
  for (const file of trial.files) removeFile(join(trialFolder(paths), file));
  // The content is the same, so everything stays connected.
  await ask(run, ["nmcli", "connection", "reload"]);
  memory.update({ card: trial.card, trial: undefined });
}

/**
 * After a kill: settings that the den was reached with stay, and all others go. The answer says which,
 * and is missing when nothing was being tried.
 */
export async function recoverNetwork(
  run: Run,
  memory: Memory,
  paths: Paths,
  { pauseMs = 3_000 }: Pick<NetworkOptions, "pauseMs">,
): Promise<"kept" | "back" | undefined> {
  const { trial } = memory.read();
  if (!trial) return undefined;
  const has = (folder: string) =>
    trial.files.every((file) => existsSync(join(folder, file)));
  const isComplete = has(lastingFolder(paths)) || has(trialFolder(paths));
  if (trial.phase === "proven" && isComplete) {
    await keep(run, memory, paths);
    return "kept";
  }
  await goBack(run, memory, paths, pauseMs);
  return "back";
}
