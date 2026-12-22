import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCertificate } from "../src/drivers/truenas/fake-certificates.ts";
import {
  alert,
  dataset,
  startFakeTrueNas,
  vm,
} from "../src/drivers/truenas/fake-truenas.ts";
import { createRedactor, recordReads } from "./check-truenas.ts";

test("only reading methods get through", async () => {
  const sent: string[] = [];
  const call = recordReads(async (method) => {
    sent.push(method);
    return null as never;
  }, []);
  await call("vm.query");
  for (const method of ["vm.stop", "pool.dataset.delete", "core.set_options"]) {
    await expect(call(method)).rejects.toThrow("not a reading method");
  }
  expect(sent).toEqual(["vm.query"]);
});

test("private text is replaced the same way everywhere, and structure stays", () => {
  const redact = createRedactor();
  expect(
    redact([
      { id: "tank/apps/diary", type: "FILESYSTEM", used: { parsed: 5 } },
      { hostname: "diary", system_serial: "12345", disk: "sda" },
      { formatted: "Pool <b>tank</b> is ill", status: "ONLINE" },
    ]),
  ).toEqual([
    { id: "name-1/apps/name-2", type: "FILESYSTEM", used: { parsed: 5 } },
    { hostname: "name-2", system_serial: "name-3", disk: "sda" },
    { formatted: "xxxx <b>xxxx</b> xx xxx", status: "ONLINE" },
  ]);
});

test("the command reports what it understood and saves nothing private", async () => {
  const certificate = makeCertificate();
  const server = startFakeTrueNas(certificate);
  const file = join(tmpdir(), `truenas-replies-${crypto.randomUUID()}.json`);
  server.state.datasets = [
    dataset("fast", { available: 1e12 }, [
      dataset("fast/apps", {}, [dataset("fast/apps/diary", { own: 5e9 })]),
    ]),
  ];
  server.state.vms = [vm(7, "secretary")];
  server.state.alerts = [alert("Any", "WARNING", "Call 192.0.2.7")];
  try {
    const run = Bun.spawn(
      [
        ...[process.execPath, `${import.meta.dir}/check-truenas.ts`],
        ...[server.url, "--save", file],
        ...["--certificate-sha256", certificate.sha256],
      ],
      {
        env: { ...process.env, TRUENAS_KEY: "1-correct-key" },
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    const ticking = setInterval(
      () =>
        server.emit('reporting.realtime:{"interval": 10}', {
          cpu: { cpu: { usage: 10 } },
        }),
      50,
    );
    const output = await new Response(run.stdout).text();
    clearInterval(ticking);
    expect(await run.exited).toBe(0);
    expect(output).toContain("Pool fast: healthy, 5.0 GB of 1005.0 GB");
    expect(output).toContain("diary (app)");

    const saved = await Bun.file(file).text();
    for (const text of ["diary", "secret", "SERIAL", "192.0.2.7", "correct"]) {
      expect(saved).not.toContain(text);
    }
    expect(JSON.parse(saved).replies.length).toBeGreaterThan(10);
    const methods = new Set(server.calls.map((call) => call.method));
    expect([...methods].filter((name) => /start|stop/.test(name))).toEqual([]);
  } finally {
    server.stop();
    await rm(file, { force: true });
  }
});
