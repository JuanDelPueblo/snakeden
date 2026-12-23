import { readFile } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import {
  askGithub,
  askRemote,
  githubApi,
  type Repo,
  repoLogin,
} from "./repo.ts";

/** What a check found. */
export type Finding = {
  /** A problem stops setup before it changes anything. */
  level: "problem" | "warning";
  /** What is wrong and the one thing to do. */
  text: string;
};

type Address = { name: string; address: string; family: string };

const ownAddresses = (): Address[] =>
  Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).map(({ address, family }) => ({ name, address, family })),
  );
/** The IPv4 addresses of a name. Rejects with the code ENOTFOUND when it has none. */
const resolveName = async (name: string) =>
  (await lookup(name, { all: true, family: 4 })).map(({ address }) => address);

const patience = 15_000;

const problem = (text: string): Finding => ({ level: "problem", text });
const warning = (text: string): Finding => ({ level: "warning", text });

/** The address of this machine in the person's Tailscale network. */
export function tailscaleAddress(
  addresses = ownAddresses(),
): string | undefined {
  return addresses.find(({ name, address, family }) => {
    const [first, second] = address.split(".").map(Number);
    return (
      name.startsWith("tailscale") &&
      family === "IPv4" &&
      first === 100 &&
      second! >= 64 &&
      second! < 128
    );
  })?.address;
}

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

/** Whether something else already listens where Traefik has to. `address` is undefined for everywhere. */
export async function checkPorts(
  address: string | undefined,
  proc = "/proc",
): Promise<Finding[]> {
  const taken = await Promise.all(
    ["net/tcp", "net/tcp6"].map((file) =>
      readFile(join(proc, file), "utf8").catch(() => ""),
    ),
  );
  const isInTheWay = (one: Listener) =>
    !address || ["0.0.0.0", "::", address].includes(one.address);
  const inTheWay = taken.flatMap(listeners).filter(isInTheWay);
  return [80, 443]
    .filter((port) => inTheWay.some((one) => one.port === port))
    .map((port) =>
      problem(
        `Another program uses port ${port}, which Traefik needs. Find it with "sudo ss -ltnp" and stop it.`,
      ),
    );
}

/** Whether the names below the domain lead to this machine. */
export async function checkNames(
  { domain, listen }: { domain: string; listen: "everyone" | "tailscale" },
  addresses = ownAddresses(),
  resolve = resolveName,
): Promise<Finding[]> {
  const name = `den.${domain}`;
  const own = addresses.filter(({ family }) => family === "IPv4");
  const tailscale = tailscaleAddress(own);
  if (listen === "tailscale" && !tailscale) {
    return [
      problem(
        "Tailscale isn't running on this machine. Start it with: sudo tailscale up",
      ),
    ];
  }
  const right = listen === "tailscale" ? tailscale : mainAddress(own);
  const record = `the A record for *.${domain}`;
  const add = right
    ? `Add an A record for *.${domain} that points to ${right}.`
    : `Add an A record for *.${domain} that points to the public address of this machine.`;

  const found = await withTimeout(resolve(name)).catch(
    (error: { code?: string }) =>
      ["ENOTFOUND", "ENODATA"].includes(error.code ?? "") ? [] : undefined,
  );
  if (!found) {
    return [
      warning(
        `This machine can't look up ${name}. Check its name server in /etc/resolv.conf.`,
      ),
    ];
  }
  if (found.length === 0) {
    return [warning(`${name} has no address yet. ${add}`)];
  }
  const wrong = found.filter((address) =>
    listen === "tailscale"
      ? address !== tailscale
      : !own.some((entry) => entry.address === address),
  );
  if (wrong.length === 0) return [];
  const where = `${name} leads to ${wrong.join(" and ")}`;
  return [
    warning(
      listen === "tailscale"
        ? `${where}, but this machine has ${tailscale} in Tailscale. Point ${record} to ${tailscale}.`
        : `${where}, which isn't an address of this machine. That's fine for the public address of your router. Otherwise, point ${record} to ${right ?? "this machine"}.`,
    ),
  ];
}

/** Where others most likely reach this machine: a public address, or else one in the local network. */
function mainAddress(own: Address[]): string | undefined {
  const candidates = own
    .filter(({ name }) => !/^(lo|docker|br-|veth|virbr|tailscale)/.test(name))
    .map(({ address }) => address);
  const isPrivate = (address: string) =>
    /^(10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(
      address,
    );
  return candidates.find((address) => !isPrivate(address)) ?? candidates[0];
}

/** Whether the token can do what certificates need: find the zone of the domain and change its records. */
export async function checkCloudflare(
  domain: string,
  token: string,
  api = "https://api.cloudflare.com/client/v4",
): Promise<Finding[]> {
  const ask = async (path: string) => {
    const response = await fetch(`${api}${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(patience),
    });
    const { result } = ((await response.json().catch(() => null)) ?? {}) as {
      result?: { id: string }[];
    };
    return { status: response.status, result };
  };
  const refused = [400, 401, 403];
  const strange = (status: number) =>
    problem(
      `Cloudflare has a problem and answered with ${status}. Run setup again later.`,
    );
  try {
    const labels = domain.split(".");
    for (let start = 0; start < labels.length - 1; start++) {
      const zone = labels.slice(start).join(".");
      const { status, result } = await ask(
        `/zones?name=${encodeURIComponent(zone)}`,
      );
      if (refused.includes(status)) {
        return [
          problem(
            "Cloudflare doesn't accept the token. Check it, or create a new one.",
          ),
        ];
      }
      if (status !== 200 || !result) return [strange(status)];
      const [first] = result;
      if (!first) continue;
      const records = await ask(`/zones/${first.id}/dns_records?per_page=1`);
      if (records.status === 200) return [];
      return [
        refused.includes(records.status)
          ? problem(
              `The Cloudflare token may not use the DNS records of ${zone}. Give it the permission "Zone, DNS, Edit" for this zone.`,
            )
          : strange(records.status),
      ];
    }
    return [
      problem(
        `The Cloudflare token doesn't see the domain ${domain}. Give it the permissions "Zone, Zone, Read" and "Zone, DNS, Edit" for the zone of this domain.`,
      ),
    ];
  } catch {
    return [
      problem(
        `This machine can't reach Cloudflare at ${new URL(api).host}. Check its network and firewall.`,
      ),
    ];
  }
}

/** Whether setup can create or change the config repo, and whether it is private. */
export async function checkRepo(
  repo: Repo,
  api = githubApi,
): Promise<Finding[]> {
  const { place, token } = repo;
  const name = place.github ?? place.url;
  const readOnly = `The token may only read the config repo ${name}. Give it the right to write the contents too.`;
  const findings: Finding[] = [];
  try {
    if (place.github) {
      const { status, body } = await askGithub(
        token,
        api,
        `/repos/${place.github}`,
      );
      if (status === 401) {
        return [
          problem(
            "GitHub doesn't accept the token of the config repo. Check the token.",
          ),
        ];
      }
      if (status === 404) {
        return [
          warning(
            `The token doesn't see ${name} on GitHub. Setup will try to create it. If it exists already, give the token access to it.`,
          ),
        ];
      }
      if (body.archived === true) {
        return [
          problem(
            `The config repo ${name} is archived. Unarchive it in its settings on GitHub.`,
          ),
        ];
      }
      const permissions = body.permissions as { push?: boolean } | undefined;
      if (permissions?.push === false) return [problem(readOnly)];
    }
    await askRemote(repo);
  } catch (error) {
    return [problem((error as Error).message)];
  }

  // What Git asks before a push. It tells about the right to write without using it.
  const mayWrite = await gitService(place.url, "receive-pack", {
    authorization: repoLogin(token),
  });
  if (mayWrite === 401 || mayWrite === 403) findings.push(problem(readOnly));
  if ((await gitService(place.url, "upload-pack")) === 200) {
    findings.push(
      warning(
        `Everyone can read the config repo ${name}. It has no passwords in it, but it's better to make it private.`,
      ),
    );
  }
  return findings;
}

/** The status with which a Git host answers. 0 without an answer. */
async function gitService(
  url: string,
  service: "receive-pack" | "upload-pack",
  headers: Record<string, string> = {},
): Promise<number> {
  try {
    const response = await fetch(`${url}/info/refs?service=git-${service}`, {
      headers,
      signal: AbortSignal.timeout(patience),
    });
    await response.body?.cancel();
    const type = response.headers.get("content-type") ?? "";
    // Some hosts show a page to log in, with the status 200.
    return response.ok && !type.includes("git-") ? 0 : response.status;
  } catch {
    return 0;
  }
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    Bun.sleep(patience).then(() => {
      throw new Error("No answer");
    }),
  ]);
}
