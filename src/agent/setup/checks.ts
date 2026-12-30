import { existsSync, statfsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import {
  denNetwork,
  denNetworkRange,
  sharedNetwork,
  sharedNetworkRange,
} from "../../config/compose.ts";
import { isDockerThere } from "../docker/by-hand.ts";
import type { Run } from "../run.ts";

const patience = 15_000;
const btrfs = 0x9123683e;

type Listener = { address: string; port: number };

/** What /proc/net/tcp and tcp6 say. IPv6 addresses are "::" or something that isn't an address. */
export function listeners(text: string): Listener[] {
  return text.split("\n").flatMap((line) => {
    const [, local, , state] = line.trim().split(/\s+/);
    const [address, port] = local?.split(":") ?? [];
    // 0A is LISTEN.
    if (state !== "0A" || !address || !port) return [];
    // The kernel writes each group of four bytes backwards.
    const last = Buffer.from(address.slice(-8), "hex").reverse().join(".");
    const isMapped = /^0{16}FFFF0000.{8}$/i.test(address);
    const isIpv4 = address.length === 8 || isMapped;
    return [
      {
        address: isIpv4 ? last : /^0+$/.test(address) ? "::" : "other IPv6",
        port: Number.parseInt(port, 16),
      },
    ];
  });
}

/** Whether something else already listens where Traefik has to. */
export async function checkPorts(proc = "/proc"): Promise<string[]> {
  const taken = await Promise.all(
    ["net/tcp", "net/tcp6"].map((file) =>
      readFile(join(proc, file), "utf8").catch(() => ""),
    ),
  );
  const all = taken.flatMap(listeners);
  return [80, 443]
    .filter((port) => all.some((one) => one.port === port))
    .map(
      (port) =>
        `Another program uses port ${port}, and SnakeDen needs it. Find it with "ss -ltnp" and stop it.`,
    );
}

/** Whether apps can be undone. Without btrfs, each update would copy all data. */
export function checkDisk(folder: string): string[] {
  let place = folder;
  while (!existsSync(place)) place = join(place, "..");
  return statfsSync(place).type === btrfs
    ? []
    : [
        `The disk with ${folder} isn't formatted with btrfs. Install SnakeDen's system again, which does that by itself.`,
      ];
}

export async function checkDocker(run: Run): Promise<string[]> {
  return (await isDockerThere(run))
    ? []
    : ["Docker isn't running. Start it with: systemctl start docker"];
}

/** Whether containers of somebody else keep the networks busy that all apps of SnakeDen share. */
export async function checkNetworks(run: Run): Promise<string[]> {
  const wanted = [
    [sharedNetwork, sharedNetworkRange],
    [denNetwork, denNetworkRange],
  ] as const;
  const problems = await Promise.all(
    wanted.map(async ([name, { subnet }]) => {
      const { code, out } = await run(["docker", "network", "inspect", name]);
      if (code !== 0) return [];
      const [network] = JSON.parse(out) as {
        IPAM?: { Config?: { Subnet?: string }[] | null };
        Containers?: Record<string, { Name: string }>;
      }[];
      const users = Object.values(network?.Containers ?? {});
      const isRight = network?.IPAM?.Config?.[0]?.Subnet === subnet;
      if (isRight || users.length === 0) return [];
      const names = users.map((one) => one.Name).sort();
      return [
        `The Docker network ${name} has other addresses than SnakeDen needs (${subnet}), and these containers use it: ${names.join(", ")}. Take them out with "docker network disconnect ${name} NAME", and run this again. SnakeDen then makes it anew.`,
      ];
    }),
  );
  return problems.flat();
}

/** Whether some network of this machine has IPv4, besides those that it makes itself. */
const hasIpv4Address = () =>
  Object.entries(networkInterfaces()).some(
    ([name, list = []]) =>
      !/^(lo|docker|br-|veth|tailscale)/.test(name) &&
      list.some(({ family }) => family === "IPv4"),
  );

/** Everything that setup needs. A name server that fails for one of them would only be noticed later. */
const places = [
  "https://github.com",
  "https://api.github.com",
  "https://api.cloudflare.com",
  "https://acme-v02.api.letsencrypt.org/directory",
  "https://registry-1.docker.io/v2/",
  "https://ghcr.io/v2/",
];

/** Whether this machine reaches the internet, and has the right time. Any answer is good enough. */
export async function checkInternet(
  urls = places,
  now = Date.now,
  hasIpv4 = hasIpv4Address,
): Promise<string[]> {
  const answers = await Promise.all(
    urls.map(async (url) => {
      try {
        const response = await fetch(url, {
          method: "HEAD",
          redirect: "manual",
          signal: AbortSignal.timeout(patience),
        });
        return { url, date: Date.parse(response.headers.get("date") ?? "") };
      } catch (error) {
        const { code, message } = error as { code?: string; message: string };
        const isClock = /not yet valid|expired|CERT_NOT_YET|CERT_HAS/i.test(
          `${code} ${message}`,
        );
        return { url, isClock, isAway: true };
      }
    }),
  );
  const isOff = answers.some(
    ({ date, isClock }) =>
      isClock || (date && Math.abs(date - now()) > 5 * 60_000),
  );
  if (isOff) {
    return [
      `The clock of this machine is wrong and says ${new Date(now()).toUTCString()}. Correct it with: timedatectl set-ntp true`,
    ];
  }
  // Neither GitHub nor its registry answers over IPv6.
  if (!hasIpv4()) {
    return [
      "This machine needs an IPv4 address, because GitHub can't be reached without one. Turn it on at your provider or in your router.",
    ];
  }
  const away = answers
    .filter(({ isAway }) => isAway)
    .map(({ url }) => new URL(url).host);
  if (away.length === urls.length) {
    return ["This machine can't reach the internet. Check its network."];
  }
  return away.length === 0
    ? []
    : [
        `This machine can't reach ${away.join(" and ")}. Check whether a firewall or a filter for ads is in the way.`,
      ];
}
