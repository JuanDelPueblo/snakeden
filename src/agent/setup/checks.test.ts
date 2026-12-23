import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkCloudflare,
  checkNames,
  checkPorts,
  checkRepo,
  type Finding,
  listeners,
  tailscaleAddress,
} from "./checks.ts";
import { cloudflare, emptyRepository, gitHost } from "./fake-hosts.ts";
import { repoPlace } from "./repo.ts";

const folder = mkdtempSync(join(tmpdir(), "snakeden-checks-"));
afterAll(() => rmSync(folder, { recursive: true }));

const lan = { name: "eth0", address: "192.0.2.10", family: "IPv4" };
const tailscale = { name: "tailscale0", address: "100.64.0.7", family: "IPv4" };
const texts = async (findings: Promise<Finding[]>) =>
  (await findings).map(({ level, text }) => `${level}: ${text}`);

const proc = join(folder, "proc");
const row = (address: string, state = "0A") =>
  `   0: ${address} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 0 0 1 1`;
const listening = (file: string, ...addresses: string[]) =>
  Bun.write(
    join(proc, file),
    `header\n${addresses.map((one) => row(one)).join("\n")}\n`,
  );
beforeEach(async () => {
  await listening("net/tcp");
  await listening("net/tcp6");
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

test("only a program at the same address is in the way", async () => {
  const check = (address?: string) => texts(checkPorts(address, proc));
  expect(await check()).toEqual([]);
  await listening("net/tcp", "0A0200C0:01BB");
  expect(await check()).toEqual([
    'problem: Another program uses port 443, which Traefik needs. Find it with "sudo ss -ltnp" and stop it.',
  ]);
  expect(await check("100.64.0.7")).toEqual([]);
  await listening("net/tcp6", "00000000000000000000000000000000:0050");
  expect(await check("100.64.0.7")).toHaveLength(1);
});

test("only an address of Tailscale's own network counts", () => {
  const other = { ...tailscale, name: "eth1" };
  const outside = { ...tailscale, address: "100.128.0.1" };
  expect(tailscaleAddress([lan, other, outside])).toBeUndefined();
  expect(tailscaleAddress([lan, tailscale])).toBe("100.64.0.7");
});

test("the name of SnakeDen has to lead to this machine", async () => {
  const domain = "example.com";
  const check = (
    listen: "everyone" | "tailscale",
    addresses: (typeof lan)[],
    resolve: () => Promise<string[]>,
  ) => texts(checkNames({ domain, listen }, addresses, resolve));
  const missing = () =>
    Promise.reject(Object.assign(new Error(), { code: "ENOTFOUND" }));

  expect(await check("everyone", [lan], async () => [lan.address])).toEqual([]);
  expect(await check("everyone", [lan], missing)).toEqual([
    "warning: den.example.com has no address yet. Add an A record for *.example.com that points to 192.0.2.10.",
  ]);
  expect(await check("everyone", [lan], async () => ["192.0.2.99"])).toEqual([
    "warning: den.example.com leads to 192.0.2.99, which isn't an address of this machine. That's fine for the public address of your router. Otherwise, point the A record for *.example.com to 192.0.2.10.",
  ]);
  expect(
    (await check("everyone", [lan], () => Promise.reject(new Error())))[0],
  ).toContain("can't look up den.example.com");

  const inside = async () => [tailscale.address];
  expect(await check("tailscale", [lan], inside)).toEqual([
    "problem: Tailscale isn't running on this machine. Start it with: sudo tailscale up",
  ]);
  expect(await check("tailscale", [lan, tailscale], inside)).toEqual([]);
  expect(
    await check("tailscale", [lan, tailscale], async () => [lan.address]),
  ).toEqual([
    "warning: den.example.com leads to 192.0.2.10, but this machine has 100.64.0.7 in Tailscale. Point the A record for *.example.com to 100.64.0.7.",
  ]);
});

test("Cloudflare's answers have different texts", async () => {
  const token = "the-right-cloudflare-token";
  const domain = "example.com";
  const seeing = cloudflare({ domain, token });
  const blind = cloudflare({ domain, token, mayReadRecords: false });
  const check = async (name: string, port = seeing.port, own = token) =>
    (
      await texts(
        checkCloudflare(name, own, `http://127.0.0.1:${port}/client/v4`),
      )
    )[0];
  try {
    expect(await check("home.lab.example.com")).toBeUndefined();
    expect(await check("example.org")).toStartWith(
      "problem: The Cloudflare token doesn't see the domain example.org.",
    );
    expect(await check(domain, seeing.port, "wrong")).toStartWith(
      "problem: Cloudflare doesn't accept the token.",
    );
    expect(await check(domain, blind.port)).toStartWith(
      "problem: The Cloudflare token may not use the DNS records of example.com.",
    );
    expect(await check(domain, 9)).toStartWith(
      "problem: This machine can't reach Cloudflare at 127.0.0.1:9.",
    );
  } finally {
    seeing.stop();
    blind.stop();
  }
});

test("a private repository that the token can change has no findings", async () => {
  await emptyRepository(join(folder, "git/home/config.git"));
  const git = gitHost({ folder: join(folder, "git"), token: "right" });
  const place = repoPlace(`http://127.0.0.1:${git.port}/home/config`);
  try {
    expect(await checkRepo({ place, token: "right" })).toEqual([]);
    expect((await texts(checkRepo({ place, token: "wrong" })))[0]).toContain(
      "doesn't accept the token",
    );
  } finally {
    git.stop();
  }
});

test("a config repo that the token can't change, or that everyone can read", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      request.url.includes("receive-pack")
        ? new Response("", { status: 403 })
        : new Response(
            `001e# service=git-upload-pack\n000000000000000000000000000000000000000000000000 capabilities^{}\0symref=HEAD:refs/heads/main\n0000`,
            {
              headers: {
                "content-type": "application/x-git-upload-pack-advertisement",
              },
            },
          ),
  });
  try {
    const place = repoPlace(`http://127.0.0.1:${server.port}/home/config`);
    const found = await texts(checkRepo({ place, token: "one" }));
    expect(found).toHaveLength(2);
    expect(found[0]).toStartWith("problem: The token may only read");
    expect(found[1]).toStartWith("warning: Everyone can read");
  } finally {
    await server.stop(true);
  }
});

test("GitHub tells whether the token can write", async () => {
  let repo: object | undefined = { permissions: { push: false } };
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      repo ? Response.json(repo) : Response.json({}, { status: 404 }),
  });
  const check = async () =>
    (
      await texts(
        checkRepo(
          { place: repoPlace("someone/config"), token: "one" },
          `http://127.0.0.1:${server.port}`,
        ),
      )
    )[0];
  try {
    expect(await check()).toStartWith("problem: The token may only read");
    repo = { archived: true };
    expect(await check()).toContain("is archived");
    repo = undefined;
    expect(await check()).toStartWith(
      "warning: The token doesn't see someone/config on GitHub.",
    );
  } finally {
    await server.stop(true);
  }
});
