import { lookup as lookUp } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { readImage, whyNotExact } from "../../config/image.ts";
import { type ImageFacts, Problem } from "../../core/drivers.ts";

const timeoutMs = 20_000;
/** What describes an image is short. Anything longer isn't one. */
const mostBytes = 4 * 1024 * 1024;

type Options = {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The addresses behind a name. */
  lookup?: (host: string) => Promise<string[]>;
  /** How long to wait before the second try when a registry is busy. */
  pauseMs?: number;
};

/** The addresses that only a home network, the machine itself or nobody has. */
const inside = new BlockList();
for (const [network, bits] of [
  ...([
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["224.0.0.0", 3],
  ] as const),
]) {
  inside.addSubnet(network, bits, "ipv4");
}
for (const [network, bits] of [
  ["::", 96],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  inside.addSubnet(network, bits, "ipv6");
}

export function isInside(address: string): boolean {
  const mapped = /^::ffff:([\d.]+)$/i.exec(address)?.[1];
  const plain = mapped ?? address;
  return inside.check(plain, isIP(plain) === 6 ? "ipv6" : "ipv4");
}

/** Where a registry is, by the name that is in front of its images. */
const hosts: Record<string, string> = { "docker.io": "registry-1.docker.io" };

export function placeOf(name: string): { host: string; path: string } {
  const [first = "", ...rest] = name.split("/");
  const hasHost = rest.length > 0 && /[.:]|^localhost$/.test(first);
  const host = hasHost ? first : "docker.io";
  const path = hasHost ? rest.join("/") : name;
  const isOfficial = host === "docker.io" && !path.includes("/");
  return {
    host: hosts[host] ?? host,
    path: isOfficial ? `library/${path}` : path,
  };
}

const manifests = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

type Manifest = {
  manifests?: {
    digest: string;
    platform?: { os?: string; architecture?: string };
  }[];
  config?: { digest: string };
};
type Config = {
  config?: {
    Volumes?: Record<string, unknown> | null;
    ExposedPorts?: Record<string, unknown> | null;
    Labels?: Record<string, string> | null;
    Env?: string[] | null;
    User?: string;
  };
};

/**
 * Asks the registry of an image what the image is now. The name can come from a file that somebody has
 * pasted, so this never asks anything in the home network, also when a registry sends it there.
 */
export function describeImages({
  fetch: request = fetch,
  lookup = async (host) =>
    (await lookUp(host, { all: true })).map(({ address }) => address),
  pauseMs = 2_000,
}: Options = {}): (image: string) => Promise<ImageFacts> {
  async function requireOutside({ protocol, hostname }: URL): Promise<void> {
    const name = hostname.replace(/^\[|\]$/g, "");
    const refuse = () => {
      throw new Problem(
        `SnakeDen asks only registries on the internet, and ${name} isn't one. Write an exact version of the image, or its digest.`,
        422,
      );
    };
    if (protocol !== "https:" || isIP(name) || !name.includes(".")) refuse();
    const addresses = await lookup(name).catch(() => []);
    if (addresses.length === 0) throw silent(name);
    if (addresses.some(isInside)) refuse();
  }

  /** Follows a registry to where it keeps its files, but never into the home network. */
  async function get(
    address: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    let url = new URL(address);
    let own = headers;
    for (let hops = 0; hops < 5; hops++) {
      await requireOutside(url);
      let response: Response;
      try {
        response = await request(url.href, {
          headers: { "User-Agent": "SnakeDen", ...own },
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw silent(url.hostname);
      }
      const next = response.headers.get("location");
      if (response.status < 300 || response.status > 399 || !next) {
        return response;
      }
      await response.body?.cancel();
      const target = new URL(next, url);
      // The token is only for the registry itself.
      if (target.host !== url.host) own = {};
      url = target;
    }
    throw silent(url.hostname);
  }

  /** Tokens by registry and image. They last only for one question. */
  function connect(image: string) {
    const { host, path } = placeOf(image);
    let token: string | undefined;

    async function ask(what: string, accept?: string): Promise<Response> {
      let hasWaited = false;
      for (;;) {
        const response = await get(`https://${host}/v2/${path}/${what}`, {
          ...(accept && { Accept: accept }),
          ...(token && { Authorization: `Bearer ${token}` }),
        });
        if (response.ok) return response;
        const challenge = response.headers.get("www-authenticate") ?? "";
        await response.body?.cancel();
        if (response.status === 401 && !token) {
          token = await login(challenge);
          if (token) continue;
        }
        const isBusy = response.status === 429 || response.status >= 500;
        if (isBusy && !hasWaited) {
          hasWaited = true;
          await sleep(pauseMs);
          continue;
        }
        throw refused(response.status);
      }
    }

    async function login(challenge: string): Promise<string | undefined> {
      const part = (name: string) =>
        new RegExp(`${name}="([^"]*)"`, "i").exec(challenge)?.[1];
      const realm = part("realm");
      if (!/^bearer /i.test(challenge) || !realm || !URL.canParse(realm)) {
        return undefined;
      }
      const url = new URL(realm);
      const service = part("service");
      if (service) url.searchParams.set("service", service);
      url.searchParams.set("scope", `repository:${path}:pull`);
      const response = await get(url.href, {});
      if (!response.ok) return undefined;
      const answer = (await read(response)) as {
        token?: string;
        access_token?: string;
      };
      return answer.token ?? answer.access_token;
    }

    function refused(status: number): Problem {
      if (status === 429) {
        return new Problem(
          `The registry of ${image} wants fewer requests. Try again in an hour, or write an exact version.`,
          503,
        );
      }
      return new Problem(
        status >= 500
          ? `The registry of ${image} has a problem of its own. Try again in a moment.`
          : `There's no such version of the image ${image}, or it's private. Check its name and its version.`,
        status >= 500 ? 502 : 422,
      );
    }

    const manifest = async (reference: string) => {
      const response = await ask(`manifests/${reference}`, manifests);
      const text = await readText(response);
      const digest = `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;
      return { digest, manifest: parse(text) as Manifest };
    };
    return {
      manifest,
      config: async (digest: string) =>
        (await read(await ask(`blobs/${digest}`))) as Config,
    };
  }

  return async (image) => {
    const { name, tag, digest: wanted } = readImage(image);
    if (!/^[a-z0-9][\w.:/-]*$/i.test(name) || !isReference(tag, wanted)) {
      throw new Problem(`"${image}" isn't the name of an image.`, 422);
    }
    const registry = connect(name);
    const top = await registry.manifest(wanted ?? tag ?? "latest");
    if (wanted && top.digest !== wanted) throw silent(name);
    const { digest } = top;
    // What it is made for differs only in the programs.
    const one = top.manifest.manifests?.find(
      ({ platform }) =>
        platform?.os === "linux" && platform.architecture === "amd64",
    );
    const own = one ?? top.manifest.manifests?.[0];
    const { config: described } = own
      ? (await registry.manifest(own.digest)).manifest
      : top.manifest;
    const { config } = described ? await registry.config(described.digest) : {};
    /** The tag that names this very image and won't move on. */
    const exact = async () => {
      if (tag !== undefined && !whyNotExact(`${name}:${tag}`)) return tag;
      const own = versionsIn(config, tag)
        .filter((next) => !whyNotExact(`${name}:${next}`))
        .slice(0, 6);
      for (const next of new Set(own)) {
        const found = await registry.manifest(next).catch(() => undefined);
        if (found?.digest === digest) return next;
      }
      return undefined;
    };
    const version = await exact();
    const kept = version ?? tag ?? "latest";
    return {
      image: `${name}:${kept}@${digest}`,
      ...(version !== undefined && { version }),
      volumes: Object.keys(config?.Volumes ?? {}),
      ports: Object.keys(config?.ExposedPorts ?? {}),
      ...(config?.User && { user: config.User }),
    };
  };
}

/** What an image says about its version, in the ways in which projects name their tags. */
function versionsIn(
  config: Config["config"],
  tag: string | undefined,
): string[] {
  const label = config?.Labels?.["org.opencontainers.image.version"]?.trim();
  const numbers = (config?.Env ?? []).flatMap((one) => {
    const [, number] = /^\w+_VERSION=v?(\d+(?:\.\d+)+)/.exec(one) ?? [];
    return number ? [number] : [];
  });
  // As in "18-alpine".
  const [, ending = ""] = /^\d+(-[a-z][\w.-]*)$/i.exec(tag ?? "") ?? [];
  return [
    // Many projects write the "v" only in one of the two places.
    ...(label ? [label, `v${label}`, label.replace(/^v/, "")] : []),
    ...numbers.map((number) => number + ending),
  ].filter((version) => /^\w[\w.-]{0,127}$/.test(version));
}

const isReference = (tag: string | undefined, digest: string | undefined) =>
  (tag === undefined || /^\w[\w.-]{0,127}$/.test(tag)) &&
  (digest === undefined || /^sha256:[0-9a-f]{64}$/.test(digest));

const silent = (host: string) =>
  new Problem(
    `${host} doesn't answer. Try again in a moment, or write an exact version of the image.`,
    502,
  );

async function readText(response: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const part of response.body ?? []) {
    length += part.length;
    if (length > mostBytes) throw unreadable();
    parts.push(part);
  }
  return Buffer.concat(parts).toString();
}

function parse(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null) return value;
  } catch {
    // The same as a value that isn't one.
  }
  throw unreadable();
}

const read = async (response: Response) => parse(await readText(response));

const unreadable = () =>
  new Problem("The registry answered with something that can't be read.", 502);
