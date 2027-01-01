import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import { isVersion6 } from "../../config/addresses.ts";
import {
  header,
  inOneLine,
  isOurs,
  type Paths,
  readOptional,
} from "./files.ts";
import { ask, lines } from "./programs.ts";

export type Network = NonNullable<Machine["network"]>;

export type NetworkOptions = {
  /**
   * Makes a new connection to the den, and says whether it has answered. On the machine that the den
   * itself runs on, the den always answers, so there it has to ask something outside of the machine.
   */
  reachDen: () => Promise<boolean>;
  /** How long the den may be away before the old settings come back. */
  patienceMs?: number;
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

export async function doesAnswer(address: string, run: Run): Promise<boolean> {
  const command = ["ping", "-c", "1", "-W", "2", address];
  return (await ask(run, command)) !== undefined;
}
