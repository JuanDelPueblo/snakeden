import { afterAll, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";
import { makeCertificate } from "./fake-certificates.ts";
import { startFakeTrueNas } from "./fake-truenas.ts";
import { openSocket, socketUrl } from "./socket.ts";

const authority = makeCertificate({ authority: true });
const certificates = {
  "a self-signed certificate": makeCertificate(),
  "an expired certificate": makeCertificate({ days: 0 }),
  "a certificate from a private authority": makeCertificate({
    signedBy: authority,
  }),
};
const other = makeCertificate();
const servers = Object.entries(certificates).map(
  ([name, certificate]) =>
    [name, certificate, startFakeTrueNas(certificate)] as const,
);
afterAll(() => {
  for (const [, , server] of servers) server.stop();
});

function open(url: string, certificateSha256?: string) {
  const target = {
    name: "Home server",
    url: socketUrl(url),
    certificateSha256,
  };
  return openSocket(target, AbortSignal.timeout(3000));
}

for (const [name, certificate, server] of servers) {
  test(`${name} is accepted with its own fingerprint`, async () => {
    const socket = await open(server.url, certificate.sha256);
    const reply = new Promise((resolve) =>
      socket.addEventListener("message", (event) => resolve(event.data)),
    );
    const call = { jsonrpc: "2.0", id: 1, method: "core.ping", params: [] };
    socket.send(JSON.stringify(call));
    expect(JSON.parse(String(await reply)).result).toBe("pong");
    socket.close();
  });

  test(`${name} is refused with another fingerprint, before TrueNAS hears anything`, async () => {
    const before = server.connections;
    // The message names the new fingerprint, because that is what the person has to compare.
    await expect(open(server.url, other.sha256)).rejects.toThrow(
      certificate.sha256,
    );
    await Bun.sleep(50);
    expect(server.connections).toBe(before);
  });

  test(`${name} is refused without a fingerprint`, async () => {
    const before = server.connections;
    await expect(open(server.url)).rejects.toThrow(
      name === "an expired certificate"
        ? "The certificate of Home server has expired."
        : "couldn't be verified",
    );
    await Bun.sleep(50);
    expect(server.connections).toBe(before);
  });
}

test("an empty fingerprint does not switch the check off", async () => {
  const [, , server] = servers[0]!;
  await expect(open(server.url, "")).rejects.toThrow("has changed");
});

test("a fingerprint is accepted in lower case and without colons", async () => {
  const [, certificate, server] = servers[0]!;
  const plain = certificate.sha256.replaceAll(":", "").toLowerCase();
  (await open(server.url, plain)).close();
});

test("a certificate from a trusted authority needs no fingerprint", async () => {
  const [, , server] = servers[2]!;
  // Bun reads extra authorities only when it starts.
  const script = `
    const { openSocket, socketUrl } = await import(${JSON.stringify(`${import.meta.dir}/socket.ts`)});
    const target = { name: "Home server", url: socketUrl("${server.url}") };
    await openSocket(target, AbortSignal.timeout(3000));
    process.exit(0);`;
  const file = join(tmpdir(), `snakeden-authority-${crypto.randomUUID()}.crt`);
  await Bun.write(file, authority.cert);
  const run = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: file },
    stderr: "inherit",
  });
  const code = await run.exited;
  await rm(file);
  expect(code).toBe(0);
});

test("an address without encryption is refused", () => {
  expect(() => socketUrl("http://nas.example.com")).toThrow("https://");
  expect(() => socketUrl("ws://nas.example.com")).toThrow("https://");
});

test("a server that isn't there gives a plain message", async () => {
  await expect(open("https://localhost:1")).rejects.toThrow("doesn't answer");
  await expect(open("https://localhost:1", other.sha256)).rejects.toThrow(
    "doesn't answer",
  );
});

test("a TrueNAS that restarts its service isn't taken for a wrong address", async () => {
  const [, certificate] = servers[0]!;
  for (const [status, message] of [
    [502, "is on, but TrueNAS doesn't answer"],
    [404, "Check the TrueNAS url"],
  ] as const) {
    const web = Bun.serve({
      port: 0,
      tls: { cert: certificate.cert, key: certificate.key },
      fetch: () => new Response(null, { status }),
    });
    await expect(
      open(`https://localhost:${web.port}`, certificate.sha256),
    ).rejects.toThrow(message);
    await web.stop(true);
  }
});

test("the variable that turns verification off for everything doesn't count here", async () => {
  const [, , server] = servers[0]!;
  const script = `
    const { openSocket, socketUrl } = await import(${JSON.stringify(`${import.meta.dir}/socket.ts`)});
    const target = { name: "Home server", url: socketUrl("${server.url}") };
    const refused = await openSocket(target, AbortSignal.timeout(3000)).then(() => false, () => true);
    process.exit(refused ? 0 : 1);`;
  const run = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    stderr: "ignore",
  });
  expect(await run.exited).toBe(0);
});

test("giving up right after the certificate check still ends the attempt", async () => {
  const [, certificate] = servers[0]!;
  const silent = createServer(certificate, (socket) => {
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => silent.listen(0, resolve));
  const { port } = silent.address() as AddressInfo;

  // The encrypted connection stops listening to the signal at the moment when it is ready.
  const leaving = new AbortController();
  const { signal } = leaving;
  signal.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
  ) => {
    AbortSignal.prototype.removeEventListener.call(signal, type, listener);
    leaving.abort();
  };
  const target = {
    name: "Home server",
    url: socketUrl(`https://localhost:${port}`),
    certificateSha256: certificate.sha256,
  };
  await expect(openSocket(target, signal)).rejects.toThrow("doesn't answer");
  silent.close();
});
