import { readImage } from "../config/image.ts";
import { placeOf, type RegistryOptions } from "./registry.ts";

type Published = {
  architectures?: string[];
  /** For an image that somebody has built on one computer, for whatever that is. */
  only?: string;
  /** When it was made. Without this one, each image is a day younger than the one before. */
  created?: string;
  labels?: Record<string, string>;
  /** Other tags that lead to the same image, such as "latest". */
  also?: string[];
};

const firstDay = Date.parse("2026-01-01");

/** For tests: registries that keep their images in memory. */
export class FakeRegistry {
  /** By host and path, then by tag. Digests lead there too. */
  private readonly images = new Map<string, Map<string, string>>();
  /** By digest. */
  readonly contents = new Map<string, string>();
  private builds = 0;
  /** What was asked, for example "GET ghcr.io /v2/team/app/tags/list?n=1000", and what let it in. */
  readonly requests: { what: string; authorization?: string }[] = [];
  /** Hosts that don't answer. */
  readonly down = new Set<string>();
  /** Hosts that want fewer requests, with their `Retry-After`. */
  readonly busy = new Map<string, string>();
  /** The only sign-in that a host accepts, as "user:password". Others let everybody in. */
  readonly signIns = new Map<string, string>();
  /** Where a host sends people for a token. Its own address without one here. */
  readonly realms = new Map<string, string>();
  pageSize = 1000;

  /** Puts an image there, also in the place of an older one with the same tag. Answers with its digest. */
  publish(
    image: string,
    {
      architectures = ["amd64", "arm64"],
      only,
      created = new Date(firstDay + ++this.builds * 86_400_000).toISOString(),
      labels = {},
      also = [],
    }: Published = {},
  ): string {
    const { name, tag = "latest" } = readImage(image);
    const { host, path } = placeOf(name);
    const Labels = { ...labels, build: `${++this.builds}` };
    const own = this.keep({
      config: {
        digest: this.keep({
          ...{ architecture: only ?? architectures[0], created },
          config: { Labels },
        }),
      },
    });
    const digest =
      only !== undefined
        ? own
        : this.keep({
            manifests: architectures.map((architecture) => ({
              ...{ digest: own, platform: { os: "linux", architecture } },
            })),
          });
    const all = this.images.get(`${host}/${path}`) ?? new Map();
    for (const one of [tag, ...also]) all.set(one, digest);
    this.images.set(`${host}/${path}`, all);
    return digest;
  }

  private keep(value: object): string {
    const text = JSON.stringify(value);
    const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    this.contents.set(`sha256:${hash}`, text);
    return `sha256:${hash}`;
  }

  answer(address: string, { method = "GET", headers }: RequestInit): Response {
    const { host, pathname, search, searchParams } = new URL(address);
    const authorization = new Headers(headers).get("authorization");
    this.requests.push({
      what: `${method} ${host} ${pathname}${search}`,
      ...(authorization && { authorization }),
    });
    if (this.down.has(host)) throw new Error("Nobody answers.");
    const wait = this.busy.get(host);
    if (wait !== undefined) {
      const headers = { ...(wait && { "retry-after": wait }) };
      return new Response("", { status: 429, headers });
    }
    if (pathname === "/token") {
      const own = searchParams.get("service") ?? "";
      const wanted = this.signIns.get(own);
      const basic = wanted && `Basic ${btoa(wanted)}`;
      // Everybody gets a token, and one without a sign-in opens nothing that is private.
      const isIn = !basic || authorization === basic;
      return Response.json({ token: isIn ? `for-${own}` : "for-nobody" });
    }
    if (authorization !== `Bearer for-${host}`) {
      if (authorization?.startsWith("Bearer")) {
        return new Response("", { status: 403 });
      }
      const realm = this.realms.get(host) ?? `https://${host}/token`;
      const challenge = `Bearer realm="${realm}",service="${host}"`;
      return new Response("", {
        ...{ status: 401, headers: { "www-authenticate": challenge } },
      });
    }
    const [, path = "", kind, reference = ""] =
      /^\/v2\/(.+)\/(tags|manifests|blobs)\/([^/]+)$/.exec(pathname) ?? [];
    const own = this.images.get(`${host}/${path}`);
    if (!own) return new Response("", { status: 404 });
    if (kind === "tags") {
      const all = [...own.keys()];
      const last = searchParams.get("last");
      const start = last === null ? 0 : all.indexOf(last) + 1;
      const tags = all.slice(start, start + this.pageSize);
      const hasMore = start + tags.length < all.length;
      const next = `</v2/${path}/tags/list?last=${tags.at(-1)}&n=${this.pageSize}>; rel="next"`;
      return Response.json(
        { name: path, tags },
        { headers: { ...(hasMore && { link: next }) } },
      );
    }
    const digest = own.get(reference) ?? reference;
    const text = this.contents.get(digest);
    if (text === undefined) return new Response("", { status: 404 });
    return new Response(method === "HEAD" ? null : text, {
      headers: { "docker-content-digest": digest },
    });
  }

  /** What a client needs to find these in place of the real ones. */
  readonly options: RegistryOptions = {
    lookup: async () => ["203.0.114.7"],
    fetch: async (url, init) => this.answer(url, init),
  };

  /** The same for another process. Its address gets the real one as `?for=`. */
  serve() {
    const server = Bun.serve({
      ...{ port: 0, hostname: "127.0.0.1" },
      fetch: (request) => {
        const real = new URL(request.url).searchParams.get("for")!;
        const { method, headers } = request;
        return this.answer(real, { method, headers });
      },
    });
    return { url: server.url.href, stop: () => server.stop(true) };
  }
}

/** Finds the registries of a `FakeRegistry` that another process serves. */
export const registriesAt = (address: string): RegistryOptions => ({
  lookup: async () => ["203.0.114.7"],
  fetch: (url, init) =>
    fetch(`${address}?for=${encodeURIComponent(url)}`, init),
});
