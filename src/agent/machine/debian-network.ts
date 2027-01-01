import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import { type Apt, missingPackages } from "./debian-change-apt.ts";
import { mustKeep } from "./debian-look.ts";
import networkScript from "./debian-network.sh" with { type: "text" };
import poolsScript from "./debian-pools.sh" with { type: "text" };
import type { Trial } from "./debian-trial.ts";
import {
  header,
  isAsWanted,
  type Paths,
  putFile,
  readOptional,
  removeFile,
} from "./files.ts";
import type { Memory } from "./memory.ts";
import {
  doesAnswer,
  fileOf,
  findCard,
  isActive,
  lastingFolder,
  type Network,
  networkDetails,
  networkProfiles,
  type NetworkOptions,
  networkTitle,
  ownFiles,
  readRoute,
} from "./network.ts";
import { ask, must } from "./programs.ts";
import { type Findings, MachineProblem } from "./types.ts";

/**
 * The network of a machine with its own Debian. NetworkManager takes over the card from whatever had it,
 * which is ifupdown after Debian's installer and systemd-networkd in many clouds. Both stay installed, and
 * get the card back when nobody keeps the change.
 */

export type DebianNetworkTools = {
  run: Run;
  paths: Paths;
  memory: Memory;
  options: NetworkOptions;
  apt?: Apt;
  trial?: Trial;
};

export async function lookAtDebianNetwork(
  { network }: Pick<Machine, "network">,
  tools: DebianNetworkTools,
): Promise<Findings> {
  const found: Findings = { changes: [], problems: [] };
  if (!network) return found;
  const { run, paths, memory } = tools;
  const card = await findCard(network, memory.read().card, run, paths);
  if (!card) {
    found.problems.push(
      "Couldn't find the network card that leads to the router, so the network stays as it is.",
    );
    return found;
  }
  const profiles = networkProfiles(network, card.address);
  const folder = lastingFolder(paths);
  const isWritten =
    ownFiles(folder).length === profiles.length &&
    profiles.every((one) => isAsWanted(fileOf(folder, one)));
  if (isWritten && (await isActive(profiles, run))) return found;
  for (const path of interfacesFiles(paths.etc)) {
    const other = userOfCard(readOptional(path) ?? "", card.name);
    if (!other) continue;
    found.problems.push(
      `${other} in ${path} uses the network card ${card.name}, so the network stays as it is. Take ${other} out of that file, and give its address to ${card.name}.`,
    );
    return found;
  }
  const missing = await missingPackages(["network-manager"], run);
  found.changes.push({
    title: networkTitle,
    details: [
      ...networkDetails(network),
      ...(missing.length > 0 ? ["NetworkManager is installed for it."] : []),
    ],
    warning: `The machine is away for a moment. ${mustKeep}`,
    exact: profiles,
    needsPerson: true,
    make: (step) => changeNetwork(network, card, tools, step),
  });
  return found;
}

async function changeNetwork(
  network: Network,
  card: { address: string; name: string },
  { run, paths, memory, options, apt, trial }: DebianNetworkTools,
  step: Step,
): Promise<void> {
  const { patienceMs = 120_000, pauseMs = 3_000, reachDen } = options;
  if ((await missingPackages(["network-manager"], run)).length > 0) {
    // Else it would take every card that nobody else has, as soon as it's installed.
    putFile({
      path: join(paths.etc, "NetworkManager/conf.d/10-snakeden.conf"),
      content: `${header}[main]\nno-auto-default=*\n`,
      mode: 0o644,
    });
    await apt!.install(["network-manager"], step, true);
  }
  const program = join(paths.helpers, "network");
  putFile({ path: program, content: networkScript, mode: 0o755 });
  putFile({
    path: join(paths.helpers, "pools"),
    content: poolsScript,
    mode: 0o755,
  });

  const folder = lastingFolder(paths);
  const files = networkProfiles(network, card.address).map((one) =>
    fileOf(folder, one),
  );
  const old = ownFiles(folder).map((name) => join(folder, name));
  const interfaces = interfacesFiles(paths.etc).filter((path) => {
    const text = readOptional(path) ?? "";
    return withoutCard(text, card.name) !== text;
  });
  const unmanaged = {
    path: join(paths.etc, "systemd/network/00-snakeden.network"),
    content: `${header}[Match]\nName=${card.name}\n\n[Link]\nUnmanaged=yes\n`,
    mode: 0o644,
  };
  const networkd = ["systemctl", "is-active", "systemd-networkd.service"];
  const hasNetworkd = (await ask(run, networkd)) !== undefined;
  const changed = [
    ...new Set([...old, ...files.map(({ path }) => path), ...interfaces]),
    unmanaged.path,
    // NetworkManager writes the servers for names into it.
    join(paths.etc, "resolv.conf"),
  ];

  const oldGateway = (await readRoute(network, run))?.gateway;
  const answers = (address: string) => doesAnswer(address, run);
  // Not every router answers. One that never did says nothing about the new settings.
  const isRouterTalking =
    oldGateway !== undefined && (await answers(oldGateway));
  const load = [program, "load", card.name];

  step(networkTitle);
  await trial!.change(
    [networkTitle],
    changed,
    async () => {
      for (const path of old) {
        if (!files.some((file) => file.path === path)) removeFile(path);
      }
      files.forEach(putFile);
      if (hasNetworkd) putFile(unmanaged);
      for (const path of interfaces) {
        const content = withoutCard(readOptional(path)!, card.name);
        putFile({ path, content, mode: 0o644 });
      }
      memory.update({ card: card.address });
    },
    async () => {
      const sentence = "The network doesn't work with these settings.";
      await must(run, load, sentence, { timeoutMs: 3 * 60_000 });
      // The same runs when the old settings come back, and these don't have to prove anything.
      if (!files.every(isAsWanted)) return;
      step("Waiting until SnakeDen answers");
      await waitForDen();
    },
    load,
  );

  async function waitForDen(): Promise<void> {
    const deadline = performance.now() + patienceMs;
    for (;;) {
      const hasDen = await reachDen().catch(() => false);
      // A den on this machine could answer without any network.
      if (hasDen && (!isRouterTalking || (await answers(network.gateway)))) {
        return;
      }
      if (performance.now() > deadline) {
        throw new MachineProblem(
          `${
            hasDen
              ? `The router ${network.gateway} doesn't answer with the new settings.`
              : "SnakeDen can't be reached with the new settings."
          } The old settings are back.`,
        );
      }
      await sleep(pauseMs);
    }
  }
}

function interfacesFiles(etc: string): string[] {
  const more = join(etc, "network/interfaces.d");
  return [
    join(etc, "network/interfaces"),
    ...(existsSync(more)
      ? readdirSync(more).map((name) => join(more, name))
      : []),
  ].filter((path) => existsSync(path));
}

const note = "#snakeden# ";
/** Words that begin a new part of interfaces(5). Whatever follows belongs to it. */
const begins =
  /^\s*(iface|auto|allow-\S+|no-auto-down|no-scripts|mapping|source|source-directory|rename|template)\s/;

/** Takes a card away from ifupdown. Its lines stay as comments, for whoever wants to know them later. */
export function withoutCard(text: string, card: string): string {
  let isIts = false;
  return text
    .split("\n")
    .map((line) => {
      const [, word] = begins.exec(line) ?? [];
      if (!word) {
        const isEmpty = /^\s*(#|$)/.test(line);
        return isIts && !isEmpty ? note + line : line;
      }
      const names = line.trim().split(/\s+/).slice(1);
      isIts = word === "iface" && names[0] === card;
      if (isIts) return note + line;
      if (!/^(auto|allow-)/.test(word) || !names.includes(card)) return line;
      const others = names.filter((name) => name !== card);
      return others.length > 0
        ? `${note}${line}\n${word} ${others.join(" ")}`
        : note + line;
    })
    .join("\n");
}

/** Such as a bridge that somebody has made of the card. Both would want it at the next start. */
export function userOfCard(text: string, card: string): string | undefined {
  let current: string | undefined;
  for (const line of text.split("\n")) {
    const words = line.trim().split(/\s+/);
    if (begins.test(line)) {
      current = words[0] === "iface" ? words[1] : undefined;
    } else if (
      current &&
      current !== card &&
      /^(bridge[_-]ports|bond-slaves|slaves|vlan-raw-device|vlan_raw_device)$/.test(
        words[0]!,
      ) &&
      words.includes(card, 1)
    ) {
      return current;
    }
  }
  return undefined;
}
