import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkInternet,
  checkNetworks,
  checkPorts,
  listeners,
} from "./checks.ts";

const folder = mkdtempSync(join(tmpdir(), "snakeden-checks-"));
afterAll(() => rmSync(folder, { recursive: true }));

const row = (address: string, state = "0A") =>
  `   0: ${address} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 0 0 1 1`;
const listening = (file: string, ...addresses: string[]) =>
  Bun.write(
    join(folder, file),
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

test("a program at a port of Traefik is in the way", async () => {
  expect(await checkPorts(folder)).toEqual([]);
  await listening("net/tcp6", "00000000000000000000000000000000:01BB");
  expect(await checkPorts(folder)).toEqual([
    'Another program uses port 443, and SnakeDen needs it. Find it with "ss -ltnp" and stop it.',
  ]);
});

test("containers of somebody else can be in the way of the shared networks", async () => {
  const check = (network: object | undefined) =>
    checkNetworks(async (command) => ({
      code: network && command.at(-1) === "proxy" ? 0 : 1,
      ...{ out: JSON.stringify([network]), error: "" },
    }));
  const network = (Subnet: string, ...names: string[]) => ({
    IPAM: { Config: [{ Subnet }] },
    Containers: Object.fromEntries(names.map((Name) => [Name, { Name }])),
  });
  expect(await check(undefined)).toEqual([]);
  expect(await check(network("172.18.0.0/16"))).toEqual([]);
  expect(await check(network("172.30.255.0/24", "wiki"))).toEqual([]);
  expect((await check(network("172.18.0.0/16", "wiki", "blog")))[0]).toContain(
    "use it: blog, wiki.",
  );
});

test("the clock, one place and the whole internet have different sentences", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response("", { headers: { date: new Date().toUTCString() } }),
  });
  const here = `http://127.0.0.1:${server.port}/`;
  const away = "http://127.0.0.1:9/";
  const withIpv4 = (urls: string[], now = Date.now) =>
    checkInternet(urls, now, () => true);
  try {
    expect(await withIpv4([here, here])).toEqual([]);
    expect((await withIpv4([here, away]))[0]).toContain(
      "can't reach 127.0.0.1:9.",
    );
    expect((await withIpv4([away]))[0]).toContain("reach the internet");
    const late = () => Date.now() + 3_600_000;
    expect((await withIpv4([here], late))[0]).toContain("clock");
    const onlyIpv6 = await checkInternet([here, away], Date.now, () => false);
    expect(onlyIpv6[0]).toStartWith("This machine needs an IPv4 address");
  } finally {
    await server.stop(true);
  }
});
