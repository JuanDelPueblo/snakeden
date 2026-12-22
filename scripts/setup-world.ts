// Everything outside the machine that setup talks to, for tests without the internet: a certificate
// authority (Pebble), Cloudflare's API, the name server of the domain, and a Git host with one empty
// repository.
//
//   bun scripts/setup-world.ts up [--address 10.0.2.2] [--machine 10.0.2.15] [--domain example.com]
//   bun scripts/setup-world.ts down
//
// `up` leaves the servers running in the background. A test calls `startWorld` instead.
// `--address` is where the machine under test reaches this one, and `--machine` is what the names
// below the domain resolve to. `up` prints the answers for setup.
import { $ } from "bun";
import { chmod, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const pebble = "ghcr.io/letsencrypt/pebble:2.10.3";
const container = "setupworld-pebble";
const ports = {
  acme: 14000,
  pebble: 15000,
  cloudflare: 14001,
  dns: 14053,
  git: 14080,
};
const tokens = {
  cloudflare: "pretend-cloudflare-token",
  repo: "pretend-repo-token",
};

type Records = { id: string; name: string; type: string; content: string }[];
type Served = { port: number; stop: () => void };

const recordTypes = { A: 1, NS: 2, SOA: 6, TXT: 16 };

/** Answers for one domain: its records, and `machine` for every name without one. */
export async function nameServer(options: {
  port: number;
  domain: string;
  machine: string;
  records: Records;
  /** Where the machine under test asks, besides 127.0.0.1. */
  address?: string;
}): Promise<Served> {
  const { domain, machine, records, address } = options;
  const encodeName = (name: string) =>
    Buffer.concat([
      ...name
        .split(".")
        .map((part) => Buffer.from([part.length, ...Buffer.from(part)])),
      Buffer.from([0]),
    ]);
  const encodeText = (text: string) =>
    Buffer.from([Buffer.byteLength(text), ...Buffer.from(text)]);
  const soa = Buffer.concat([
    encodeName(`ns.${domain}`),
    encodeName(`admin.${domain}`),
    // Serial, refresh, retry, expire and how long a missing name is remembered
    Buffer.from(Uint32Array.of(1, 60, 60, 60, 0).buffer).swap32(),
  ]);

  const answer = (query: Buffer): Buffer => {
    const labels: string[] = [];
    let at = 12;
    while (query[at]) {
      const start = at + 1;
      at = start + query[at]!;
      labels.push(query.toString("latin1", start, at));
    }
    const name = labels.join(".").toLowerCase();
    const type = query.readUInt16BE(at + 1);
    const known = name === domain || name.endsWith(`.${domain}`);
    const values: Buffer[] = [];
    if (type === recordTypes.TXT) {
      for (const record of records) {
        if (record.type === "TXT" && record.name === name)
          values.push(encodeText(record.content.replace(/^"|"$/g, "")));
      }
    } else if (type === recordTypes.A && known) {
      values.push(Buffer.from(machine.split(".").map(Number)));
    } else if (name === domain && type === recordTypes.SOA) {
      values.push(soa);
    } else if (name === domain && type === recordTypes.NS) {
      values.push(encodeName(`ns.${domain}`));
    }
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    // An answer with authority, and "no such name" for other domains
    header.writeUInt16BE(0x8580 | (known ? 0 : 3), 2);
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
        record.writeUInt16BE(value.length, 10);
        return Buffer.concat([record, value]);
      }),
    ]);
  };

  const tcp = Bun.listen<{ received: Buffer }>({
    hostname: "0.0.0.0",
    port: options.port,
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
  const listen = async (hostname: string) =>
    Bun.udpSocket({
      hostname,
      port: tcp.port,
      socket: {
        data(socket, data, port, from) {
          socket.send(answer(Buffer.from(data)), port, from);
        },
        // Whoever asked may be gone already.
        error() {},
      },
    });
  // Not one socket for all addresses: its answer to a container would leave from another address than
  // the question went to.
  const udp = [await listen("127.0.0.1")];
  if (address && address !== "127.0.0.1") {
    // In QEMU, the address exists only for the guest and leads to 127.0.0.1.
    const socket = await listen(address).catch(() => undefined);
    if (socket) udp.push(socket);
  }
  return {
    port: tcp.port,
    stop: () => {
      for (const socket of udp) socket.close();
      tcp.stop(true);
    },
  };
}

/** The part of Cloudflare's API that setup and Traefik use, with one zone. */
export function cloudflare(options: {
  port: number;
  domain: string;
  token: string;
  records: Records;
  /** Whether the token may see the DNS records. */
  mayReadRecords?: boolean;
  log?: (line: string) => void;
}): Served {
  const { domain, token, records, mayReadRecords = true } = options;
  const zone = { id: "pretend-zone", name: domain, status: "active" };
  const success = (result: unknown) =>
    Response.json({
      success: true,
      errors: [],
      messages: [],
      result,
      ...(Array.isArray(result) && {
        result_info: {
          page: 1,
          per_page: 50,
          count: result.length,
          total_count: result.length,
          total_pages: 1,
        },
      }),
    });
  const failure = (status: number, code: number, message: string) =>
    Response.json(
      {
        success: false,
        errors: [{ code, message }],
        messages: [],
        result: null,
      },
      { status },
    );
  const server = Bun.serve({
    port: options.port,
    async fetch(request) {
      const url = new URL(request.url);
      options.log?.(`${request.method} ${url.pathname}${url.search}`);
      if (request.headers.get("authorization") !== `Bearer ${token}`)
        return failure(403, 9109, "Invalid access token");
      const path = url.pathname.replace(/^\/client\/v4/, "");
      const name = url.searchParams.get("name");
      if (path === "/zones")
        return success(!name || name === domain ? [zone] : []);
      const [, record] =
        path.match(/^\/zones\/pretend-zone\/dns_records(?:\/([^/]+))?$/) ?? [];
      if (!path.startsWith("/zones/pretend-zone/dns_records"))
        return failure(404, 7003, "Could not route to the request");
      if (!mayReadRecords) return failure(403, 10000, "Authentication error");
      if (request.method === "POST") {
        const { name, type, content } =
          (await request.json()) as Records[number];
        const added = { id: Bun.randomUUIDv7(), name, type, content };
        records.push(added);
        return success(added);
      }
      if (request.method === "DELETE") {
        const index = records.findIndex(({ id }) => id === record);
        if (index < 0) return failure(404, 81044, "Record does not exist.");
        records.splice(index, 1);
        return success({ id: record });
      }
      const type = url.searchParams.get("type");
      return success(
        records.filter(
          (entry) =>
            (!name || entry.name === name) && (!type || entry.type === type),
        ),
      );
    },
  });
  return { port: server.port!, stop: () => void server.stop(true) };
}

/** Serves the bare repositories below `folder` to whoever has the token. */
export function gitHost(options: {
  port: number;
  folder: string;
  token: string;
}): Served {
  const server = Bun.serve({
    port: options.port,
    async fetch(request) {
      const url = new URL(request.url);
      const login = request.headers.get("authorization") ?? "";
      const [user, password] = Buffer.from(
        login.replace(/^basic /i, ""),
        "base64",
      )
        .toString()
        .split(":");
      // Komodo sends the token as the name.
      if (user !== options.token && password !== options.token)
        return new Response("The token is wrong.\n", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="Git"' },
        });
      const body = await request.arrayBuffer();
      const run = Bun.spawn(["git", "http-backend"], {
        stdin: new Uint8Array(body),
        stdout: "pipe",
        stderr: "inherit",
        env: {
          PATH: process.env.PATH,
          GIT_PROJECT_ROOT: options.folder,
          GIT_HTTP_EXPORT_ALL: "1",
          GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
          REQUEST_METHOD: request.method,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          CONTENT_LENGTH: `${body.byteLength}`,
          HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
          REMOTE_USER: "setup",
        },
      });
      const output = Buffer.from(await new Response(run.stdout).arrayBuffer());
      const end = output.indexOf("\r\n\r\n");
      const headers = new Headers();
      for (const line of output.toString("latin1", 0, end).split("\r\n")) {
        const [name, ...value] = line.split(": ");
        if (name) headers.set(name, value.join(": "));
      }
      const status = Number.parseInt(headers.get("status") ?? "200", 10);
      headers.delete("status");
      return new Response(output.subarray(end + 4), { status, headers });
    },
  });
  return { port: server.port!, stop: () => void server.stop(true) };
}

/** An empty repository that accepts pushes. */
export async function emptyRepository(folder: string): Promise<void> {
  await $`git init --quiet --bare --initial-branch=main ${folder}`.quiet();
  await $`git -C ${folder} config http.receivepack true`.quiet();
}

const folder = join(tmpdir(), "snakeden-setupworld");
const answersFile = join(folder, "answers.env");
const logFile = join(tmpdir(), "snakeden-setupworld.log");

export type World = {
  /** The SNAKEDEN_* answers for setup. */
  answers: Record<string, string>;
  /** The file to copy to SNAKEDEN_ACME_CA on the machine. Pebble's own HTTPS uses it. */
  certificate: string;
  /** The file with the root that signs the certificates of the apps. */
  root: string;
};

let running: Served[] = [];

async function makeCertificate(address: string) {
  const names = [
    "DNS:localhost",
    "DNS:host.docker.internal",
    ...new Set(["127.0.0.1", "10.0.2.2", "172.17.0.1", address]),
  ].map((name) => (name.startsWith("DNS:") ? name : `IP:${name}`));
  await Bun.write(
    join(folder, "names"),
    `subjectAltName=${names.join(",")}\nextendedKeyUsage=serverAuth\n`,
  );
  const openssl = (...args: string[]) => $`openssl ${args}`.cwd(folder).quiet();
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"];
  await openssl(
    ...["req", "-x509", "-nodes", ...key, "-days", "3650"],
    ...["-subj", "/CN=Setup world", "-keyout", "ca.key", "-out", "ca.pem"],
  );
  await openssl(
    ...["req", "-nodes", ...key, "-subj", "/CN=Pebble"],
    ...["-keyout", "pebble.key", "-out", "pebble.csr"],
  );
  await openssl(
    ...["x509", "-req", "-in", "pebble.csr", "-CA", "ca.pem"],
    ...["-CAkey", "ca.key", "-CAcreateserial", "-days", "3650"],
    ...["-extfile", "names", "-out", "pebble.pem"],
  );
  // Pebble isn't root in its container.
  await chmod(join(folder, "pebble.key"), 0o644);
}

async function waitFor(what: string, check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check().catch(() => false)) return;
    await Bun.sleep(100);
  }
  throw new Error(`${what} didn't start.`);
}

/** `address` is where the machine under test reaches this computer. */
export async function startWorld(
  address: string,
  options: {
    machine?: string;
    domain?: string;
    log?: (line: string) => void;
  } = {},
): Promise<World> {
  const { machine = "10.0.2.15", domain = "example.com", log } = options;
  await stopWorld();
  await mkdir(join(folder, "git"), { recursive: true });
  await emptyRepository(join(folder, "git/home/config.git"));
  await makeCertificate(address);
  await Bun.write(
    join(folder, "pebble.json"),
    JSON.stringify({
      pebble: {
        listenAddress: `0.0.0.0:${ports.acme}`,
        managementListenAddress: `0.0.0.0:${ports.pebble}`,
        certificate: "/world/pebble.pem",
        privateKey: "/world/pebble.key",
        httpPort: 80,
        tlsPort: 443,
        ocspResponderURL: "",
        externalAccountBindingRequired: false,
        profiles: {
          default: { description: "90 days", validityPeriod: 7_776_000 },
        },
      },
    }),
  );

  const records: Records = [];
  const zone = { domain, records };
  running.push(
    await nameServer({ ...zone, port: ports.dns, machine, address }),
  );
  running.push(
    cloudflare({
      ...zone,
      port: ports.cloudflare,
      token: tokens.cloudflare,
      log,
    }),
  );
  running.push(
    gitHost({
      port: ports.git,
      folder: join(folder, "git"),
      token: tokens.repo,
    }),
  );
  const dockerOptions = [
    ...["--detach", "--name", container, "--network", "host"],
    ...["--env", "PEBBLE_VA_NOSLEEP=1", "--volume", `${folder}:/world:ro`],
  ];
  const settings = [
    ...["-config", "/world/pebble.json"],
    ...["-dnsserver", `127.0.0.1:${ports.dns}`],
  ];
  await $`docker run ${dockerOptions} ${pebble} ${settings}`.quiet();

  const certificate = join(folder, "ca.pem");
  const root = join(folder, "root.pem");
  const ca = await Bun.file(certificate).text();
  await waitFor("Pebble", async () => {
    const address = `https://127.0.0.1:${ports.pebble}/roots/0`;
    const response = await fetch(address, { tls: { ca } });
    await Bun.write(root, await response.text());
    return response.ok;
  });
  return {
    answers: {
      SNAKEDEN_DOMAIN: domain,
      SNAKEDEN_CLOUDFLARE_TOKEN: tokens.cloudflare,
      SNAKEDEN_REPO: `http://${address}:${ports.git}/home/config`,
      SNAKEDEN_REPO_TOKEN: tokens.repo,
      SNAKEDEN_ACME_SERVER: `https://${address}:${ports.acme}/dir`,
      SNAKEDEN_ACME_CA: "/root/test/acme-ca.pem",
      SNAKEDEN_CLOUDFLARE_API: `http://${address}:${ports.cloudflare}/client/v4`,
      SNAKEDEN_DNS_RESOLVERS: `${address}:${ports.dns}`,
    },
    certificate,
    root,
  };
}

/** Ends what `startWorld` started, also when another process did. */
export async function stopWorld(): Promise<void> {
  for (const { stop } of running) stop();
  running = [];
  await $`docker rm --force ${container}`.quiet().nothrow();
  const pid = await Bun.file(join(folder, "pid"))
    .text()
    .catch(() => "");
  // The number may belong to another program by now.
  const command = () =>
    Bun.file(`/proc/${pid}/cmdline`)
      .text()
      .catch(() => "");
  if (pid && (await command()).includes("setup-world")) {
    process.kill(Number(pid));
    while (await command()) await Bun.sleep(20);
  }
  await rm(folder, { recursive: true, force: true });
}

/** Starts the world in a process that stays. */
async function up(options: string[]) {
  await stopWorld();
  const log = Bun.file(logFile);
  await Bun.write(log, "");
  const server = Bun.spawn(
    [process.execPath, import.meta.path, "serve", ...options],
    { stdin: "ignore", stdout: log, stderr: log, detached: true },
  );
  await waitFor(
    "The world",
    async () =>
      server.exitCode !== null || (await Bun.file(answersFile).exists()),
  );
  if (server.exitCode !== null)
    throw new Error(`The world didn't start. Look at ${logFile}.`);
  server.unref();
  console.log(await Bun.file(answersFile).text());
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      address: { type: "string", default: "10.0.2.2" },
      machine: { type: "string" },
      domain: { type: "string" },
    },
  });
  const [command] = positionals;
  if (command === "up") await up(process.argv.slice(3));
  else if (command === "down") await stopWorld();
  else if (command === "serve") {
    const log = (line: string) => console.log(`Cloudflare: ${line}`);
    const world = await startWorld(values.address, { ...values, log });
    await Bun.write(join(folder, "pid"), `${process.pid}`);
    const answers = Object.entries(world.answers).map(
      ([key, value]) => `${key}=${value}\n`,
    );
    await Bun.write(
      answersFile,
      `${answers.join("")}
# Copy ${world.certificate} to ${world.answers.SNAKEDEN_ACME_CA} on the machine.
# The certificates of the apps are signed by ${world.root}.
# These lines are also in ${answersFile}, and the log is ${logFile}.
`,
    );
  } else {
    console.error("Usage: bun scripts/setup-world.ts up|down");
    process.exitCode = 1;
  }
}
