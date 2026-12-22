import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cloudflare,
  emptyRepository,
  gitHost,
} from "../../scripts/setup-world.ts";
import {
  checkMachine,
  listeners,
  type Machine,
  tailscaleAddress,
} from "./checks.ts";
import { findExisting } from "./existing.ts";
import { container, fakeDocker } from "./fake-docker.ts";
import { host as realHost } from "./host.ts";
import type { Answers, Host, NewAnswers, Setup } from "./types.ts";

const folder = mkdtempSync(join(tmpdir(), "snakeden-checks-"));
const token = "the-right-cloudflare-token";
const zone = { port: 0, domain: "example.com", token, records: [] };
const dns = cloudflare(zone);
const blindDns = cloudflare({ ...zone, mayReadRecords: false });
const git = gitHost({
  port: 0,
  folder: join(folder, "git"),
  token: "repo-token",
});
await emptyRepository(join(folder, "git/home/config.git"));
afterAll(() => {
  for (const { stop } of [dns, blindDns, git]) stop();
  rmSync(folder, { recursive: true });
});

let docker: { version: string; ps: string; more?: Host };
const host: Host = {
  async run(command, options) {
    if (command[0] !== "docker") return realHost.run(command, options);
    if (docker.more && command[1] !== "version") {
      return docker.more.run(command, options);
    }
    const out = command[1] === "version" ? docker.version : docker.ps;
    return { code: out ? 0 : 1, out, error: "" };
  },
};
const cloudflareAt = (port: number) => `http://127.0.0.1:${port}/client/v4`;
const answers: NewAnswers = {
  mode: "new",
  machine: "Test",
  repo: `http://127.0.0.1:${git.port}/home/config`,
  repoToken: "repo-token",
  domain: "example.com",
  cloudflareToken: token,
  listen: "everyone",
  takeOver: false,
  certificates: { cloudflareApi: cloudflareAt(dns.port) },
  versions: {},
};
const lan = { name: "eth0", address: "192.0.2.10", family: "IPv4" };
const tailscale = { name: "tailscale0", address: "100.64.0.7", family: "IPv4" };
let machine: Machine;
const check = (
  changes: Partial<Answers> = {},
  existing: Parameters<typeof checkMachine>[1] = {},
) =>
  checkMachine(
    {
      answers: { ...answers, ...changes },
      folder: join(folder, "not/there"),
      host,
    } as Setup<Answers>,
    existing,
    machine,
  );
const proc = (name: string, text: string) =>
  Bun.write(join(folder, "proc", name), text);

const row = (address: string, state = "0A") =>
  `   0: ${address} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 0 0 1 1`;

beforeEach(async () => {
  docker = { version: "29.1.0\n", ps: "app\t9000/tcp\n" };
  machine = {
    proc: join(folder, "proc"),
    addresses: () => [lan],
    resolve: async () => ["192.0.2.10"],
    githubApi: "http://127.0.0.1:9",
  };
  await proc("net/tcp", "");
  await proc("net/tcp6", "");
  await proc("cpuinfo", "flags\t\t: fpu sse avx avx2\n");
  await proc("meminfo", "MemTotal:        4030000 kB\n");
});

test("a good machine has no findings", async () => {
  expect(await check()).toEqual([]);
});

test("everything that is wrong comes at once", async () => {
  docker.version = "";
  machine.resolve = () =>
    Promise.reject(Object.assign(new Error(), { code: "ENOTFOUND" }));
  await proc("cpuinfo", "flags\t\t: fpu sse\n");
  await proc("meminfo", "MemTotal:        1000000 kB\n");
  await proc("net/tcp", `header\n${row("00000000:01BB")}\n`);
  const findings = await check({
    repoToken: "wrong-token",
    cloudflareToken: "wrong-token",
  });
  expect(findings.map(({ level, text }) => `${level}: ${text}`)).toEqual([
    "problem: Docker doesn't answer. Start it with: sudo systemctl start docker",
    `problem: The config repo ${answers.repo} doesn't accept the token. Check SNAKEDEN_REPO_TOKEN.`,
    'problem: Another program uses port 443, which Traefik needs. Find it with "sudo ss -ltnp" and stop it.',
    'problem: The processor has no AVX, which Komodo\'s database needs. In a virtual machine, set the type of its processor to "host".',
    "warning: This machine has 1.0 GB of memory. Give it at least 2 GB, or it may become slow.",
    "warning: den.example.com and komodo.example.com have no address yet. Add an A record for *.example.com that points to 192.0.2.10.",
    "problem: Cloudflare doesn't accept the token. Check SNAKEDEN_CLOUDFLARE_TOKEN, or create a new one.",
  ]);
});

const texts = async (...args: Parameters<typeof check>) =>
  (await check(...args)).map(({ text }) => text);

test("an old Docker has to be updated", async () => {
  docker.version = "24.0.9\n";
  expect(await texts()).toEqual([
    "Docker 24.0.9 is too old. Update it to version 25 or newer.",
  ]);
});

test("a port is named with the container that has it", async () => {
  docker.ps =
    "app\t9000/tcp\nweb\t0.0.0.0:80-81->80-81/tcp, [::]:80-81->80-81/tcp\n";
  expect(await texts()).toEqual([
    "The container web uses port 80, which Traefik needs. Stop it with: docker stop web",
  ]);
  const traefik = {
    part: "traefik" as const,
    ours: false,
    files: [],
    services: [],
  };
  expect(await texts({}, { traefik })).toEqual([]);
});

test("without a Cloudflare token, only the names are checked", async () => {
  machine.resolve = async () => ["192.0.2.99"];
  const found = await texts({
    cloudflareToken: undefined,
    certificates: { cloudflareApi: cloudflareAt(9) },
  });
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("lead to 192.0.2.99");
});

test("the space matters only until setup has worked once", async () => {
  const place = join(folder, "not/there");
  const disk = spyOn(files, "statfs").mockResolvedValue({
    bavail: 2,
    bsize: 1e9,
  } as never);
  try {
    expect((await texts())[0]).toContain("Only 2.0 GB are free");
    await Bun.write(join(place, "version"), "older\n");
    expect(await texts()).toEqual([]);
  } finally {
    disk.mockRestore();
    rmSync(place, { recursive: true, force: true });
  }
});

test("the kernel's list of ports is read", () => {
  const list = [
    row("0100007F:0050"),
    row("00000000:0050", "01"),
    row("00000000000000000000000000000000:01BB"),
    row("0000000000000000FFFF00000A0200C0:0050"),
  ];
  expect(listeners(list.join("\n"))).toEqual([
    { address: "127.0.0.1", port: 80 },
    { address: "::", port: 443 },
    { address: "192.0.2.10", port: 80 },
  ]);
});

test("with Tailscale, only its address matters", async () => {
  await proc("net/tcp", row("0A0200C0:01BB"));
  expect(await texts({ listen: "tailscale" })).toEqual([
    "Tailscale isn't running on this machine. Start it with: sudo tailscale up",
  ]);
  machine.addresses = () => [lan, tailscale];
  expect(await texts({ listen: "tailscale" })).toEqual([
    "den.example.com and komodo.example.com lead to 192.0.2.10, but this machine has 100.64.0.7 in Tailscale. Point the A record for *.example.com to 100.64.0.7.",
  ]);
  machine.resolve = async () => ["100.64.0.7"];
  expect(await texts({ listen: "tailscale" })).toEqual([]);
  await proc("net/tcp", row("07004064:01BB"));
  expect(await texts({ listen: "tailscale" })).toHaveLength(1);

  const other = { ...tailscale, name: "eth1" };
  const outside = { ...tailscale, address: "100.128.0.1" };
  expect(tailscaleAddress([lan, other, outside])).toBeUndefined();
});

test("with Tailscale, a Traefik that's there already must not listen elsewhere", async () => {
  machine.addresses = () => [
    { name: "lo", address: "127.0.0.1", family: "IPv4" },
    lan,
    tailscale,
  ];
  machine.resolve = async () => ["100.64.0.7"];
  const found = async (HostIp: string) => {
    const traefik = container("web-traefik-1", {
      image: "traefik:v3.7.23",
      args: ["traefik", "--entrypoints.https.address=:8443"],
    });
    traefik.HostConfig.PortBindings = {
      "8443/tcp": [{ HostIp, HostPort: "443" }],
      "8080/tcp": [{ HostIp: "", HostPort: "8080" }],
    };
    docker.more = fakeDocker([traefik]);
    return check(
      { listen: "tailscale" },
      await findExisting(docker.more, folder),
    );
  };
  for (const address of ["", "0.0.0.0", "::", "192.0.2.10"]) {
    expect(await found(address)).toEqual([
      {
        level: "problem",
        text: expect.stringContaining("also listens outside Tailscale"),
      },
    ]);
  }
  expect(await found("100.64.0.7")).toEqual([]);
  expect(await found("127.0.0.1")).toEqual([]);
});

test("a name that leads to a router is only a warning", async () => {
  machine.resolve = async (name) =>
    name.startsWith("den") ? ["192.0.2.99"] : ["192.0.2.10"];
  expect(await check()).toEqual([
    {
      level: "warning",
      text: "den.example.com leads to 192.0.2.99, which isn't an address of this machine. That's fine for the public address of your router. Otherwise, point the A record for *.example.com to 192.0.2.10.",
    },
  ]);
});

test("Cloudflare's answers have different texts", async () => {
  machine.resolve = async () => ["192.0.2.10"];
  expect(await texts({ domain: "home.lab.example.com" })).toEqual([]);
  expect((await texts({ domain: "example.org" }))[0]).toStartWith(
    "The Cloudflare token doesn't see the domain example.org.",
  );
  const api = (port: number) => ({
    certificates: { cloudflareApi: cloudflareAt(port) },
  });
  expect((await texts(api(blindDns.port)))[0]).toStartWith(
    "The Cloudflare token may not use the DNS records of example.com.",
  );
  expect((await texts(api(9)))[0]).toStartWith(
    "This machine can't reach Cloudflare at 127.0.0.1:9.",
  );
});

/** Answers GET with what `routes` has for the path. */
function answering(routes: Record<string, () => Response>) {
  const server = Bun.serve({
    port: 0,
    fetch: ({ url }) =>
      routes[new URL(url).pathname]?.() ?? new Response("", { status: 404 }),
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

test("a config repo that the token can't change, or that everyone can read", async () => {
  const refs = "001e# service=git-upload-pack\n0000";
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      request.url.includes("receive-pack")
        ? new Response("", { status: 403 })
        : new Response(
            `${refs}00000000000000000000000000000000000000000000 capabilities^{}\0symref=HEAD:refs/heads/main\n0000`,
            {
              headers: {
                "content-type": "application/x-git-upload-pack-advertisement",
              },
            },
          ),
  });
  try {
    const found = await check({
      repo: `http://127.0.0.1:${server.port}/home/config`,
    });
    expect(found.map(({ level }) => level)).toEqual(["problem", "warning"]);
    expect(found[0]!.text).toContain("may only read the config repo");
    expect(found[1]!.text).toContain("Everyone can read the config repo");
  } finally {
    await server.stop(true);
  }
});

test("GitHub tells whether the token can write", async () => {
  let repo: object | undefined = { permissions: { push: false } };
  const { url, stop } = answering({
    "/repos/someone/config": () =>
      repo ? Response.json(repo) : Response.json({}, { status: 404 }),
  });
  machine.githubApi = url;
  try {
    expect((await texts({ repo: "someone/config" }))[0]).toContain(
      "may only read the config repo someone/config",
    );
    repo = { archived: true };
    expect((await texts({ repo: "someone/config" }))[0]).toContain("archived");
    repo = undefined;
    expect(await check({ repo: "someone/config" })).toMatchObject([
      { level: "warning" },
    ]);
  } finally {
    await stop();
  }
});

test("a machine that joins needs a Komodo that is new enough", async () => {
  let version = "2.4.0";
  const { url, stop } = answering({ "/version": () => new Response(version) });
  const join = {
    mode: "join" as const,
    komodoUrl: url.replace("http", "ws"),
    onboardingKey: "key",
  };
  // Its own ports and processor don't matter.
  await proc("net/tcp", row("00000000:01BB"));
  await proc("cpuinfo", "flags\t\t: fpu\n");
  try {
    expect(await texts(join)).toEqual([]);
    version = "2.2.9";
    expect((await texts(join))[0]).toContain("has version 2.2.9");
    version = "<html>";
    expect((await texts(join))[0]).toStartWith("Komodo doesn't answer at");
  } finally {
    await stop();
  }
});
