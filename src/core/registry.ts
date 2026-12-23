import { lookup as lookUp } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { getDomain } from "tldts";
import { isTag } from "../config/newer-tags.ts";
import { Problem } from "./drivers.ts";

const timeoutMs = 20_000;
/** What describes an image is short, and a list of versions comes in parts. Anything longer isn't one. */
const mostBytes = 4 * 1024 * 1024;
/** A part has a thousand tags. Projects that build each change have a few hundred thousand of them. */
const mostParts = 500;

export type RegistryOptions = {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The addresses behind a name. */
  lookup?: (host: string) => Promise<string[]>;
  /** How long to wait before the second try when a registry is busy. Without it, there is none. */
  pauseMs?: number;
};

/** Where to ask about an image, and as whom. */
export type RegistryAccess = {
  /** As Docker keeps it: the name and the password in base64. */
  auth?: string;
  /** Somebody has written this registry into their own files, so it may also be at home. */
  mayBeInside?: boolean;
};

/** The registry wants fewer requests. */
export class RegistryBusy extends Problem {
  override name = "RegistryBusy";
  constructor(
    message: string,
    /** What it says itself, if anything. */
    readonly againMs: number | undefined,
  ) {
    super(message, 503);
  }
}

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

/** The name of the registry of an image, as people write it. Docker Hub has several. */
export function registryOf(image: string): string {
  const [first = "", ...rest] = image.split("/");
  if (rest.length === 0 || !/[.:]|^localhost$/.test(first)) return "docker.io";
  return dockerHub.test(first) ? "docker.io" : first;
}
const dockerHub =
  /^((index|registry|registry-1)\.)?docker\.io$|^(registry\.)?hub\.docker\.com$/;

export function placeOf(name: string): { host: string; path: string } {
  const host = registryOf(name);
  const [first = "", ...rest] = name.split("/");
  const hasHost = rest.length > 0 && registryOf(`${first}/x`) === host;
  const isNamed = hasHost && /[.:]|^localhost$/.test(first);
  const path = isNamed ? rest.join("/") : name;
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

export type Manifest = {
  manifests?: {
    digest: string;
    platform?: { os?: string; architecture?: string };
  }[];
  config?: { digest: string };
};
export type ImageConfig = {
  architecture?: string;
  created?: string;
  config?: {
    Volumes?: Record<string, unknown> | null;
    ExposedPorts?: Record<string, unknown> | null;
    Labels?: Record<string, string> | null;
    Env?: string[] | null;
    User?: string;
  };
};

export type Registry = ReturnType<ReturnType<typeof registryClient>>;

/** Whether both belong to the same owner, as with registry-1.docker.io and auth.docker.io. */
function isSameSite(one: URL, other: URL): boolean {
  if (one.host === other.host) return true;
  const [a, b] = [one, other].map(({ hostname }) =>
    getDomain(hostname, { allowPrivateDomains: true }),
  );
  return a !== null && a === b;
}

/**
 * Asks registries about images. Names can come from files that somebody has pasted, and answers from
 * anybody, so without `mayBeInside` this never asks anything in the home network, also when a registry
 * sends it there. A sign-in never goes to another site than the registry's own.
 */
export function registryClient({
  fetch: request = fetch,
  lookup = async (host) =>
    (await lookUp(host, { all: true })).map(({ address }) => address),
  pauseMs,
}: RegistryOptions = {}) {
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

  return (image: string, { auth, mayBeInside }: RegistryAccess = {}) => {
    const { host, path } = placeOf(image);
    const found = URL.parse(`https://${host}`);
    if (!found) throw new Problem(`${image} isn't the name of an image.`, 422);
    const home: URL = found;
    let token: string | undefined;

    /** Follows a registry to where it keeps its files. What lets this in stays with the first host. */
    async function get(
      address: string,
      { method = "GET", headers }: Asked,
    ): Promise<Response> {
      let url = new URL(address);
      let own = headers;
      for (let hops = 0; hops < 5; hops++) {
        const isOwn =
          mayBeInside && url.protocol === "https:" && isSameSite(url, home);
        if (!isOwn) await requireOutside(url);
        let response: Response;
        try {
          response = await request(url.href, {
            headers: { "User-Agent": "SnakeDen", ...own },
            ...{ method, redirect: "manual" },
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
        const target = URL.parse(next, url);
        if (!target) break;
        // The token is only for the registry itself.
        if (target.host !== url.host) own = {};
        url = target;
      }
      throw silent(url.hostname);
    }

    async function ask(
      what: string,
      { method, accept }: { method?: string; accept?: string } = {},
    ): Promise<Response> {
      let hasWaited = false;
      let logins = 0;
      for (;;) {
        const response = await get(`${home.origin}/v2/${path}/${what}`, {
          method,
          headers: {
            ...(accept && { Accept: accept }),
            ...(token && { Authorization: token }),
          },
        });
        if (response.ok) return response;
        const { status, headers } = response;
        await response.body?.cancel();
        // A token lasts for some minutes, and a long list can take as long.
        if (status === 401 && logins < 2) {
          logins++;
          token = await login(headers.get("www-authenticate") ?? "");
          if (token) continue;
        }
        const isBusy = status === 429 || status >= 500;
        if (isBusy && !hasWaited && pauseMs !== undefined) {
          hasWaited = true;
          await sleep(pauseMs);
          continue;
        }
        throw refused(status, headers);
      }
    }

    /** Answers with what lets the next request in. */
    async function login(challenge: string): Promise<string | undefined> {
      if (/^basic\b/i.test(challenge)) return auth && `Basic ${auth}`;
      const part = (name: string) =>
        new RegExp(`${name}="([^"]*)"`, "i").exec(challenge)?.[1];
      const url = URL.parse(part("realm") ?? "");
      if (!/^bearer /i.test(challenge) || !url) return undefined;
      const service = part("service");
      if (service) url.searchParams.set("service", service);
      url.searchParams.set("scope", `repository:${path}:pull`);
      // Whoever answers for the registry could name any address here.
      const isOwn = url.protocol === "https:" && isSameSite(url, home);
      const response = await get(url.href, {
        headers: auth && isOwn ? { Authorization: `Basic ${auth}` } : {},
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) throw refused(429, response.headers);
        return undefined;
      }
      const answer = (await read(response)) as {
        token?: unknown;
        access_token?: unknown;
      };
      const found = answer.token ?? answer.access_token;
      return typeof found === "string" && /^[\x21-\x7e]+$/.test(found)
        ? `Bearer ${found}`
        : undefined;
    }

    function refused(status: number, headers: Headers): Problem {
      if (status === 429) {
        return new RegistryBusy(
          `The registry of ${image} wants fewer requests. Try again in an hour, or write an exact version.`,
          readWait(headers.get("retry-after")),
        );
      }
      return new Problem(
        status >= 500
          ? `The registry of ${image} has a problem of its own. Try again in a moment.`
          : `The registry doesn't have ${image}, or it's private. Check its name and its version.`,
        status >= 500 ? 502 : 422,
      );
    }

    async function manifest(reference: string) {
      const response = await ask(`manifests/${reference}`, {
        accept: manifests,
      });
      const text = await readText(response);
      const digest = `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;
      return { digest, manifest: parse(text) as Manifest };
    }

    return {
      manifest,
      config: async (digest: string) =>
        (await read(await ask(`blobs/${digest}`))) as ImageConfig,

      /** The digest that a tag leads to now. Docker Hub doesn't count this as a download. */
      async digest(tag: string): Promise<string> {
        const response = await ask(`manifests/${tag}`, {
          ...{ method: "HEAD", accept: manifests },
        }).catch((error: unknown) => {
          // Some know no HEAD.
          if (error instanceof RegistryBusy) throw error;
          return undefined;
        });
        const digest = response?.headers.get("docker-content-digest") ?? "";
        return isDigest(digest) ? digest : (await manifest(tag)).digest;
      },

      async tags(most = mostParts): Promise<string[]> {
        const all: string[] = [];
        const list = `/v2/${path}/tags/list`;
        let query = "?n=1000";
        for (let part = 0; part < most; part++) {
          const response = await ask(`tags/list${query}`);
          const { tags } = (await read(response)) as { tags?: unknown };
          for (const tag of Array.isArray(tags) ? tags : []) {
            if (isTag(tag)) all.push(tag);
          }
          const [, link] =
            /<([^>]*)>\s*;\s*rel="?next"?/i.exec(
              response.headers.get("link") ?? "",
            ) ?? [];
          const next = link && URL.parse(link, `${home.origin}${list}`);
          // It only goes on in the same list.
          if (!next || next.pathname !== list || next.search === query) {
            return all;
          }
          query = next.search;
        }
        throw new Problem(`${image} has too many versions to read them all.`);
      },
    };
  };
}

type Asked = { method?: string; headers: Record<string, string> };

export const isDigest = (text: string): boolean =>
  /^sha256:[0-9a-f]{64}$/.test(text);

/** The seconds or the date in `Retry-After`. */
function readWait(text: string | null): number | undefined {
  const seconds = Number(text ?? "");
  const ms = Number.isNaN(seconds)
    ? Date.parse(text!) - Date.now()
    : seconds * 1000;
  return ms > 0 ? ms : undefined;
}

export const silent = (host: string) =>
  new Problem(
    `${host} doesn't answer. Try again in a moment, or write an exact version of the image.`,
    502,
  );

async function readText(response: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for await (const part of response.body ?? []) {
      length += part.length;
      if (length > mostBytes) throw unreadable();
      parts.push(part);
    }
  } catch {
    // The same when the line breaks in the middle.
    throw unreadable();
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

/** Asking again brings the same answer. */
export class UnreadableAnswer extends Problem {
  override name = "UnreadableAnswer";
}
const unreadable = () =>
  new UnreadableAnswer(
    "The registry answered with something that can't be read.",
    502,
  );
