import { access, constants, exists, readFile, statfs } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { hideInLog } from "../core/log.ts";
import {
  findExisting,
  httpsAddresses,
  needsCloudflareToken,
} from "./existing.ts";
import {
  askGithub,
  askRemote,
  githubApi,
  repoLogin,
  repoPlace,
} from "./repo.ts";
import type {
  Answers,
  Existing,
  Finding,
  Host,
  JoinAnswers,
  NewAnswers,
  Setup,
} from "./types.ts";

type Address = { name: string; address: string; family: string };

/** What the checks look at besides Docker and the internet. Tests put pretend values in its place. */
export type Machine = {
  /** /proc */
  proc: string;
  addresses: () => Address[];
  /** The IPv4 addresses of a name. Rejects with the code ENOTFOUND when it has none. */
  resolve: (name: string) => Promise<string[]>;
  githubApi: string;
};

const thisMachine: Machine = {
  proc: "/proc",
  addresses: () =>
    Object.entries(networkInterfaces()).flatMap(([name, list]) =>
      (list ?? []).map(({ address, family }) => ({ name, address, family })),
    ),
  resolve: async (name) =>
    (await lookup(name, { all: true, family: 4 })).map(
      ({ address }) => address,
    ),
  githubApi,
};

const patience = 15_000;
/** The first one with `start_interval`, which the Compose files use. */
const oldestDocker = 25;
const gigabyte = 1e9;

const problem = (text: string): Finding => ({ level: "problem", text });
const warning = (text: string): Finding => ({ level: "warning", text });

const noTailscale = problem(
  "Tailscale isn't running on this machine. Start it with: sudo tailscale up",
);

type Found = { traefik?: Existing; komodo?: Existing };

/** Everything that would make setup fail later, at once. Changes nothing. */
export async function checkMachine(
  setup: Setup<Answers>,
  existing?: Found,
  machine: Machine = thisMachine,
): Promise<Finding[]> {
  const { answers, host, folder } = setup;
  const docker = await checkDocker(host);
  const works = docker.length === 0;
  const found: Found =
    existing ??
    (works ? await findExisting(host, folder).catch(() => ({})) : {});
  const checks: Promise<Finding[]>[] = [
    checkFolder(folder),
    checkRepo(setup, machine.githubApi),
  ];
  if (answers.mode === "join") {
    checks.push(checkKomodo(answers));
  } else {
    if (!found.traefik) {
      checks.push(checkPorts(answers, works ? host : undefined, machine));
    } else if (!(await needsCloudflareToken(folder, found.traefik))) {
      // Setup didn't write its settings, so the answer doesn't change where it listens.
      checks.push(checkListening(answers, found.traefik, host, machine));
    }
    if (!found.komodo) checks.push(checkProcessor(machine));
    checks.push(checkMemory(machine), checkNames(answers, machine));
    const { cloudflareToken } = answers;
    if (cloudflareToken) checks.push(checkCloudflare(answers, cloudflareToken));
  }
  return [...docker, ...(await Promise.all(checks)).flat()];
}

/** The address of this machine in the person's Tailscale network. */
export function tailscaleAddress(
  addresses = thisMachine.addresses(),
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

async function checkDocker(host: Host): Promise<Finding[]> {
  const { code, out } = await host.run(
    ["docker", "version", "--format", "{{.Server.Version}}"],
    { timeout: patience },
  );
  const version = out.trim();
  if (code !== 0 || version === "") {
    return [
      problem(
        "Docker doesn't answer. Start it with: sudo systemctl start docker",
      ),
    ];
  }
  const major = Number.parseInt(version, 10);
  return major < oldestDocker
    ? [
        problem(
          `Docker ${version} is too old. Update it to version ${oldestDocker} or newer.`,
        ),
      ]
    : [];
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

async function checkPorts(
  answers: NewAnswers,
  host: Host | undefined,
  { proc, addresses }: Machine,
): Promise<Finding[]> {
  const wanted =
    answers.listen === "tailscale" ? tailscaleAddress(addresses()) : undefined;
  if (answers.listen === "tailscale" && !wanted) return [noTailscale];
  const isInTheWay = (address: string) =>
    !wanted || ["0.0.0.0", "::", "[::]", wanted].includes(address);

  const taken = await Promise.all(
    ["net/tcp", "net/tcp6"].map((file) =>
      readFile(join(proc, file), "utf8").catch(() => ""),
    ),
  );
  const running = await host?.run(
    ["docker", "ps", "--format", "{{.Names}}\t{{.Ports}}"],
    { timeout: patience },
  );
  const containers = (running?.out ?? "").split("\n").map((line) => {
    const [name = "", ports = ""] = line.split("\t");
    return { name, ports: publishedPorts(ports) };
  });

  return [80, 443].flatMap((port) => {
    const owner = containers.find(({ ports }) =>
      ports.some(
        ({ address, from, to }) =>
          from <= port && port <= to && isInTheWay(address),
      ),
    );
    if (owner) {
      return [
        problem(
          `The container ${owner.name} uses port ${port}, which Traefik needs. Stop it with: docker stop ${owner.name}`,
        ),
      ];
    }
    const isTaken = taken
      .flatMap(listeners)
      .some((entry) => entry.port === port && isInTheWay(entry.address));
    return isTaken
      ? [
          problem(
            `Another program uses port ${port}, which Traefik needs. Find it with "sudo ss -ltnp" and stop it.`,
          ),
        ]
      : [];
  });
}

/** Whether a Traefik that's there already opens the den to more people than the answer says. */
async function checkListening(
  { listen }: NewAnswers,
  traefik: Existing,
  host: Host,
  { addresses }: Machine,
): Promise<Finding[]> {
  if (listen !== "tailscale") return [];
  const wanted = tailscaleAddress(addresses());
  if (!wanted) return [noTailscale];
  const own = addresses()
    .filter(({ name }) => /^(lo$|tailscale)/.test(name))
    .map(({ address }) => address);
  const others = (await httpsAddresses(traefik, host)).filter(
    (address) => !own.includes(address),
  );
  return others.length === 0
    ? []
    : [
        problem(
          `SNAKEDEN_LISTEN is tailscale, but the Traefik on this machine also listens outside Tailscale, so others could open SnakeDen and Komodo. Let it listen only at ${wanted}, or set SNAKEDEN_LISTEN=everyone.`,
        ),
      ];
}

/** Reads "0.0.0.0:80-81->80-81/tcp, [::]:443->443/tcp, 9000/tcp". */
function publishedPorts(text: string) {
  const pattern = /([^\s,]+):(\d+)(?:-(\d+))?->[\d-]+\/tcp/g;
  return [...text.matchAll(pattern)].map(([, address, from, to]) => ({
    address: address!,
    from: Number(from),
    to: Number(to ?? from),
  }));
}

async function checkFolder(folder: string): Promise<Finding[]> {
  // It doesn't exist before the first run.
  let place = folder;
  for (;;) {
    try {
      await access(place, constants.W_OK);
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOENT" || place === dirname(place)) {
        return [
          problem(
            `Setup can't write to ${place}. Run it as root, on a disk that isn't read-only.`,
          ),
        ];
      }
      place = dirname(place);
    }
  }
  // Written after the first run that worked. From then on, setup itself uses the space.
  if (await exists(join(folder, "version"))) return [];
  const { bavail, bsize } = await statfs(place);
  const free = bavail * bsize;
  return free < 10 * gigabyte
    ? [
        problem(
          `Only ${(free / gigabyte).toFixed(1)} GB are free on the disk with ${folder}, and setup needs 10 GB. Make room.`,
        ),
      ]
    : [];
}

async function checkProcessor({ proc }: Machine): Promise<Finding[]> {
  const text = await readFile(join(proc, "cpuinfo"), "utf8").catch(() => "");
  const flags = /^flags\s*:(.*)$/m.exec(text)?.[1]?.split(" ");
  if (flags && !flags.includes("avx")) {
    return [
      problem(
        'The processor has no AVX, which Komodo\'s database needs. In a virtual machine, set the type of its processor to "host".',
      ),
    ];
  }
  // The same limit on ARM: the database needs ARMv8.2, and a Raspberry Pi 4 has less.
  const features = /^Features\s*:(.*)$/m.exec(text)?.[1]?.split(" ");
  return features && !features.includes("atomics")
    ? [
        problem(
          "The processor is too old for Komodo's database, which needs ARMv8.2. Use another machine.",
        ),
      ]
    : [];
}

async function checkMemory({ proc }: Machine): Promise<Finding[]> {
  const text = await readFile(join(proc, "meminfo"), "utf8").catch(() => "");
  const kilobytes = Number(/^MemTotal:\s+(\d+)/m.exec(text)?.[1] ?? Infinity);
  // A machine with 2 GB shows a little less.
  return kilobytes < 1_800_000
    ? [
        warning(
          `This machine has ${(kilobytes / 1e6).toFixed(1)} GB of memory. Give it at least 2 GB, or it may become slow.`,
        ),
      ]
    : [];
}

async function checkNames(
  { domain, listen }: NewAnswers,
  { addresses, resolve }: Machine,
): Promise<Finding[]> {
  const names = [`den.${domain}`, `komodo.${domain}`];
  const own = addresses().filter(({ family }) => family === "IPv4");
  const tailscale = tailscaleAddress(own);
  // The other check says that Tailscale is missing.
  if (listen === "tailscale" && !tailscale) return [];
  const right = listen === "tailscale" ? tailscale : mainAddress(own);
  const record = `the A record for *.${domain}`;
  const add = right
    ? `Add an A record for *.${domain} that points to ${right}.`
    : `Add an A record for *.${domain} that points to the public address of this machine.`;

  const found = await Promise.all(
    names.map((name) =>
      withTimeout(resolve(name)).catch((error: { code?: string }) =>
        ["ENOTFOUND", "ENODATA"].includes(error.code ?? "") ? [] : undefined,
      ),
    ),
  );
  if (found.includes(undefined)) {
    return [
      warning(
        `This machine can't look up ${names[0]}. Check its name server in /etc/resolv.conf.`,
      ),
    ];
  }
  const missing = names.filter((_, index) => found[index]!.length === 0);
  if (missing.length > 0) {
    const has = missing.length > 1 ? "have" : "has";
    return [warning(`${missing.join(" and ")} ${has} no address yet. ${add}`)];
  }
  const isRight = (address: string) =>
    listen === "tailscale"
      ? address === tailscale
      : own.some((entry) => entry.address === address);
  const elsewhere = names.filter((_, index) => !found[index]!.every(isRight));
  if (elsewhere.length === 0) return [];
  const wrong = [...new Set(found.flatMap((list) => list!))].filter(
    (address) => !isRight(address),
  );
  const lead = elsewhere.length > 1 ? "lead" : "leads";
  const where = `${elsewhere.join(" and ")} ${lead} to ${wrong.join(" and ")}`;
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

async function checkCloudflare(
  { domain, certificates }: NewAnswers,
  cloudflareToken: string,
): Promise<Finding[]> {
  hideInLog([cloudflareToken]);
  const api =
    certificates.cloudflareApi ?? "https://api.cloudflare.com/client/v4";
  const ask = async (path: string) => {
    const response = await fetch(`${api}${path}`, {
      headers: { authorization: `Bearer ${cloudflareToken}` },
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
            "Cloudflare doesn't accept the token. Check SNAKEDEN_CLOUDFLARE_TOKEN, or create a new one.",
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

async function checkRepo(
  { answers, host }: Setup<Answers>,
  api: string,
): Promise<Finding[]> {
  const place = repoPlace(answers.repo);
  const name = place.github ?? place.url;
  const readOnly = `The token may only read the config repo ${name}. Give it the right to write the contents too.`;
  const findings = unencrypted(
    `the config repo ${name}`,
    "the token",
    place.url,
  );
  try {
    if (place.github) {
      const { status, body } = await askGithub(
        answers.repoToken,
        api,
        `/repos/${place.github}`,
      );
      if (status === 401) {
        return [
          problem(
            "GitHub doesn't accept the token of the config repo. Check SNAKEDEN_REPO_TOKEN.",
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
    await askRemote({ place, token: answers.repoToken, host });
  } catch (error) {
    return [problem((error as Error).message)];
  }

  // What Git asks before a push. It tells about the right to write without using it.
  const mayWrite = await gitService(place.url, "receive-pack", {
    authorization: repoLogin(answers.repoToken),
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

function unencrypted(what: string, secret: string, url: string): Finding[] {
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" || /^(localhost|127\..*)$/.test(hostname)
    ? []
    : [
        warning(
          `The way to ${what} isn't encrypted, so others in the network can read ${secret}. Use an address with https:// if there is one.`,
        ),
      ];
}

async function checkKomodo({ komodoUrl }: JoinAnswers): Promise<Finding[]> {
  const url = `${komodoUrl.replace(/\/+$/, "").replace(/^ws/, "http")}/version`;
  let version = "";
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(patience),
    });
    if (response.ok) version = (await response.text()).trim();
  } catch {
    // The same as an answer from something else
  }
  const [, major, minor] = /^v?(\d+)\.(\d+)\.\d+/.exec(version) ?? [];
  if (!major) {
    return [
      problem(
        `Komodo doesn't answer at ${komodoUrl}. Check SNAKEDEN_KOMODO_URL and that this machine can reach it.`,
      ),
    ];
  }
  return Number(major) < 2 || (major === "2" && Number(minor) < 3)
    ? [
        problem(
          `The Komodo at ${komodoUrl} has version ${version}. Update it to 2.3 or newer first.`,
        ),
      ]
    : unencrypted("Komodo", "the onboarding key", url);
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    Bun.sleep(patience).then(() => {
      throw new Error("No answer");
    }),
  ]);
}
