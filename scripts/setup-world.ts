// Everything on the internet that setup talks to, for the test in setup-test.ts: a certificate authority
// (Pebble), Cloudflare, GitHub, and the name server. It runs in a network of its own, where it has the real
// names and addresses, so the program under test needs no switch for tests.
//
//   bun scripts/setup-world.ts <folder> <domain>
//
// The folder has the binary of Pebble, and gets ca.pem and the repositories.
import { $ } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  allRights,
  emptyRepository,
  type PretendRecord,
  pretendCloudflare,
  pretendGithub,
  type Rights,
} from "../src/agent/setup/fake-hosts.ts";

export const world = {
  /** Where all of it is, seen from the machine. */
  address: "10.99.0.1",
  machine: "10.99.0.2",
  /** Name servers that Traefik asks by their address. */
  resolvers: ["1.1.1.1", "1.0.0.1"],
  tokens: {
    write: "pretend-write-token",
    read: "pretend-read-token",
    images: "pretend-images-token",
    cloudflare: "pretend-cloudflare-token",
  },
  login: "Someone",
  repo: "someone/config",
};

/** What else is on the internet, for the rehearsal in image/test. It comes as JSON in the variable WORLD. */
type More = {
  /** Names that lead to another address, where something else answers. */
  names?: Record<string, string>;
  /** Names behind which another server answers over HTTP. */
  proxies?: Record<string, string>;
  /** Who may download private images from ghcr.io, and which those are. All others are for everybody. */
  images?: { user: string; password: string; private: string[] };
  /** Names that aren't pretended, because the machine reaches the real ones. */
  real?: string[];
  records?: Omit<PretendRecord, "id">[];
  /** More tokens of GitHub, or others in place of those with the same name. */
  tokens?: Record<string, Rights>;
};
const more: More = JSON.parse(process.env.WORLD ?? "{}");
const { names = {}, proxies = {}, real = [] } = more;
const hosts = [
  ...["github.com", "api.github.com", "api.cloudflare.com"],
  ...["acme-v02.api.letsencrypt.org", "registry-1.docker.io", "ghcr.io"],
  ...Object.keys(proxies),
].filter((host) => !real.includes(host));
const acme = 14_000;
const recordTypes = { A: 1, NS: 2, SOA: 6, TXT: 16 };

function answerTo(
  query: Buffer,
  domain: string,
  records: PretendRecord[],
): Buffer {
  const encodeName = (name: string) =>
    Buffer.concat([
      ...name
        .split(".")
        .map((part) => Buffer.from([part.length, ...Buffer.from(part)])),
      Buffer.from([0]),
    ]);
  const labels: string[] = [];
  let at = 12;
  while (query[at]) {
    const start = at + 1;
    at = start + query[at]!;
    labels.push(query.toString("latin1", start, at));
  }
  const name = labels.join(".").toLowerCase();
  const type = query.readUInt16BE(at + 1);
  const own = records.filter((record) => record.name === name);
  const toAddress = (text: string) => Buffer.from(text.split(".").map(Number));
  const values: Buffer[] = [];
  const isDomain = name === domain;
  const isServer =
    hosts.includes(name) || name in names || name === `ns.${domain}`;
  if (type === recordTypes.TXT) {
    for (const { content, type } of own) {
      if (type !== "TXT") continue;
      const text = content.replace(/^"|"$/g, "");
      values.push(Buffer.from([text.length, ...Buffer.from(text)]));
    }
  } else if (type === recordTypes.A) {
    if (isServer) values.push(toAddress(names[name] ?? world.address));
    for (const { content, type } of own) {
      if (type === "A") values.push(toAddress(content));
    }
  } else if (isDomain && type === recordTypes.SOA) {
    // Serial, refresh, retry, expire and how long a missing name is remembered
    const numbers = Buffer.from(Uint32Array.of(1, 60, 60, 60, 0).buffer);
    const [server, admin] = [`ns.${domain}`, `admin.${domain}`].map(encodeName);
    values.push(Buffer.concat([server!, admin!, numbers.swap32()]));
  } else if (isDomain && type === recordTypes.NS) {
    values.push(encodeName(`ns.${domain}`));
  }
  const isKnown = isDomain || isServer || own.length > 0;
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  // An answer with authority, and "no such name" for what isn't there
  header.writeUInt16BE(0x8580 | (isKnown ? 0 : 3), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(values.length, 6);
  return Buffer.concat([
    header,
    query.subarray(12, at + 5),
    ...values.map((value) => {
      const record = Buffer.alloc(12);
      // The name is the one in the question, at byte 12.
      record.writeUInt16BE(0xc00c, 0);
      record.writeUInt16BE(type, 2);
      record.writeUInt16BE(1, 4);
      record.writeUInt32BE(1, 6);
      record.writeUInt16BE(value.length, 10);
      return Buffer.concat([record, value]);
    }),
  ]);
}

/** The tokens in this file of the folder have ended, one in each line. */
const endedFile = "ended-tokens";
/** While this file is in the folder, no name server finds Let's Encrypt. */
export const lostFile = "lets-encrypt-is-lost";

async function serveNames(
  folder: string,
  domain: string,
  records: PretendRecord[],
) {
  const answer = (query: Buffer) => {
    const reply = answerTo(query, domain, records);
    if (query.includes("letsencrypt") && existsSync(join(folder, lostFile))) {
      // "Something went wrong here", without an answer
      reply.writeUInt16BE(0x8182, 2);
      reply.writeUInt16BE(0, 6);
      return reply.subarray(0, query.length);
    }
    return reply;
  };
  for (const hostname of ["127.0.0.1", world.address, ...world.resolvers]) {
    Bun.listen<{ received: Buffer }>({
      ...{ hostname, port: 53 },
      socket: {
        open(socket) {
          socket.data = { received: Buffer.alloc(0) };
        },
        data(socket, data) {
          let received = Buffer.concat([socket.data.received, data]);
          while (
            received.length > 2 &&
            received.length >= 2 + received.readUInt16BE(0)
          ) {
            const end = 2 + received.readUInt16BE(0);
            const reply = answer(received.subarray(2, end));
            const length = Buffer.alloc(2);
            length.writeUInt16BE(reply.length);
            socket.write(Buffer.concat([length, reply]));
            received = received.subarray(end);
          }
          socket.data.received = received;
        },
      },
    });
    await Bun.udpSocket({
      ...{ hostname, port: 53 },
      socket: {
        data(socket, data, port, from) {
          socket.send(answer(Buffer.from(data)), port, from);
        },
      },
    });
  }
}

async function makeCertificate(folder: string) {
  const all = [...hosts, ...Object.keys(names), "localhost"];
  const alternatives = all.map((name) => `DNS:${name}`);
  await Bun.write(
    join(folder, "names"),
    `subjectAltName=${alternatives.join(",")},IP:127.0.0.1\nextendedKeyUsage=serverAuth\n`,
  );
  const openssl = (...args: string[]) => $`openssl ${args}`.cwd(folder).quiet();
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"];
  await openssl(
    ...["req", "-x509", "-nodes", ...key, "-days", "30"],
    ...["-subj", "/CN=Setup world", "-keyout", "ca.key", "-out", "ca.pem"],
  );
  await openssl(
    ...["req", "-nodes", ...key, "-subj", "/CN=World"],
    ...["-keyout", "world.key", "-out", "world.csr"],
  );
  await openssl(
    ...["x509", "-req", "-in", "world.csr", "-CA", "ca.pem"],
    ...["-CAkey", "ca.key", "-CAcreateserial", "-days", "30"],
    ...["-extfile", "names", "-out", "world.pem"],
  );
}

/** Asks another server, and gives its answer back without looking into it. Images can be large. */
async function passOn(request: Request, target: string): Promise<Response> {
  const { hostname, pathname, search } = new URL(request.url);
  const headers = new Headers(request.headers);
  if (more.images && hostname === "ghcr.io") {
    const refusal = refuseImage(request, more.images);
    if (refusal) return refusal;
    headers.delete("authorization");
  }
  const { method } = request;
  const hasBody = method !== "GET" && method !== "HEAD";
  const answer = await fetch(target + pathname + search, {
    ...{ method, headers, redirect: "manual", decompress: false },
    ...(hasBody && { body: await request.arrayBuffer() }),
  });
  if (hostname === "ghcr.io" || method === "HEAD") return answer;
  // Passed on in pieces, it would lose its length, and restic takes that for a damaged file.
  return new Response(await answer.arrayBuffer(), answer);
}

/** Asks for a token like the registry of GitHub: everybody gets one, but it doesn't open everything. */
function refuseImage(
  request: Request,
  images: NonNullable<More["images"]>,
): Response | undefined {
  const { pathname } = new URL(request.url);
  const [kind, value] = request.headers.get("authorization")?.split(" ") ?? [];
  if (pathname === "/token") {
    // Docker asks this way first, and with GET when it's refused.
    if (request.method === "POST") return new Response(null, { status: 405 });
    const login = Buffer.from(`${images.user}:${images.password}`);
    if (!value) return Response.json({ token: "everybody" });
    return value === login.toString("base64")
      ? Response.json({ token: "owner" })
      : Response.json({ errors: [{ code: "DENIED" }] }, { status: 403 });
  }
  const isPrivate = images.private.some((name) =>
    pathname.startsWith(`/v2/${name}/`),
  );
  if (kind === "Bearer" && (value === "owner" || !isPrivate)) return undefined;
  const errors = [{ code: "UNAUTHORIZED", message: "authentication required" }];
  return Response.json(
    { errors },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer realm="https://ghcr.io/token",service="ghcr.io"`,
      },
    },
  );
}

async function serve(folder: string, domain: string) {
  const records: PretendRecord[] = (more.records ?? []).map((record) => ({
    ...record,
    id: Bun.randomUUIDv7(),
  }));
  await mkdir(join(folder, "git"), { recursive: true });
  await emptyRepository(join(folder, `git/${world.repo}.git`));
  await makeCertificate(folder);
  await serveNames(folder, domain, records);
  await Bun.write(
    join(folder, "pebble.json"),
    JSON.stringify({
      pebble: {
        listenAddress: `127.0.0.1:${acme}`,
        managementListenAddress: `127.0.0.1:${acme + 1}`,
        ...{ certificate: "world.pem", privateKey: "world.key" },
        ...{ httpPort: 80, tlsPort: 443, ocspResponderURL: "" },
        externalAccountBindingRequired: false,
        profiles: {
          default: { description: "90 days", validityPeriod: 7_776_000 },
        },
      },
    }),
  );
  Bun.spawn(
    ["./pebble", "-config", "pebble.json", "-dnsserver", "127.0.0.1:53"],
    {
      cwd: folder,
      env: { PEBBLE_VA_NOSLEEP: "1", PEBBLE_WFE_NONCEREJECT: "0" },
      stdout: Bun.file(join(folder, "pebble.log")),
      stderr: "inherit",
    },
  );

  const { tokens, login } = world;
  const github = pretendGithub({
    folder: join(folder, "git"),
    tokens: {
      [tokens.write]: { ...allRights, login },
      [tokens.read]: { contents: "read", login },
      [tokens.images]: { login, scopes: "read:packages" },
      ...more.tokens,
    },
    hasEnded: (token) => {
      const file = join(folder, endedFile);
      const ended = existsSync(file) ? readFileSync(file, "utf8") : "";
      return ended.split("\n").includes(token);
    },
  });
  const cloudflare = pretendCloudflare({
    ...{ domain, records },
    tokens: { [tokens.cloudflare]: "edit" },
  });
  const ca = await Bun.file(join(folder, "ca.pem")).text();
  Bun.serve({
    ...{ hostname: world.address, port: 443 },
    // A part of a backup or an image.
    ...{ maxRequestBodySize: 1024 ** 3, idleTimeout: 255 },
    tls: {
      cert: Bun.file(join(folder, "world.pem")),
      key: Bun.file(join(folder, "world.key")),
    },
    async fetch(request) {
      const { hostname, pathname } = new URL(request.url);
      const target = proxies[hostname];
      if (target) return await passOn(request, target);
      console.log(`${request.method} ${hostname}${pathname}`);
      if (hostname === "github.com" && pathname !== "/") {
        return github.git(request, pathname);
      }
      if (hostname === "api.github.com" && pathname !== "/") {
        return github.api(request, pathname);
      }
      if (hostname === "api.cloudflare.com" && pathname !== "/") {
        return cloudflare(request, pathname.replace("/client/v4", ""));
      }
      if (hostname.startsWith("acme-")) {
        const path = pathname === "/directory" ? "/dir" : pathname;
        const headers = new Headers(request.headers);
        // Pebble makes its addresses from the name that it was asked by.
        headers.set("host", hostname);
        const answer = await fetch(`https://127.0.0.1:${acme}${path}`, {
          ...{ method: request.method, headers },
          ...(request.method === "POST" && {
            body: await request.arrayBuffer(),
          }),
          tls: { ca },
        });
        return new Response(await answer.arrayBuffer(), answer);
      }
      return new Response("Hello\n");
    },
  });
  // What signs the certificates of the apps, as the machine has to trust it too.
  for (;;) {
    const root = await fetch(`https://127.0.0.1:${acme + 1}/roots/0`, {
      tls: { ca },
    }).catch(() => undefined);
    if (root?.ok) {
      await Bun.write(join(folder, "trust.pem"), ca + (await root.text()));
      break;
    }
    await Bun.sleep(100);
  }
}

if (import.meta.main) {
  const [folder = "", domain = ""] = process.argv.slice(2);
  await serve(folder, domain);
}
