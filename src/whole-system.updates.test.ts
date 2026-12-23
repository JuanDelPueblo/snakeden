// The system of a machine gets a new version, goes back by date, and shows what was changed on it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DenState, Operation } from "./core/types.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const wiki = `services:
  web:
    image: wiki:1.0.0
    restart: unless-stopped
`;
const first = { version: "20261212" };
const second = { version: "20261222" };

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem({
    [`${machineId}/machine.toml`]: "",
    [`${machineId}/wiki/compose.yaml`]: wiki,
  });
  await system.join();
  system.publishSystems([first], true);
  system.startAgent();
  await system.until(system.app("wiki"), "the app in Git");
  await system.change("/api/config/apply", await system.applyAll());
}, 30_000);
afterAll(() => system.stop());

const machineIn = ({ machines }: DenState) => machines[0]!;
const updatesIn = (state: DenState) => machineIn(state).system?.updates;
const check = () =>
  system.post("/api/machines/updates/check", { id: machineId });
const steps = ({ steps }: Operation) => steps.map(({ title }) => title);

/** Restarts the machine, and plays the part of its power button. */
async function restart(update?: string): Promise<Operation> {
  const { bootId } = machineIn(await system.read()).system!;
  const id = await system.begin("/api/machines/restart", {
    ...{ id: machineId, seen: bootId, apps: [`${machineId}/wiki`] },
    ...(update && { update }),
  });
  await system.agentEnded();
  system.startAgent();
  return await system.endOf(id);
}

test("a new version is downloaded, and starts with the restart that the person wants", async () => {
  const start = await system.until(
    (state) => updatesIn(state)?.checkedAt && updatesIn(state),
    "the first look, which the machine takes by itself",
  );
  expect(start).toMatchObject({ runs: { name: "20261212" } });
  expect(start).not.toHaveProperty("available");

  system.publishSystems([first, second]);
  expect((await check()).status).toBe(204);
  const { available } = await system.until(
    (state) => updatesIn(state)?.available && updatesIn(state),
    "the new version",
  );
  const seen = available!.id;
  const done = await system.change("/api/machines/updates/download", {
    ...{ id: machineId, seen },
  });
  expect(done).toMatchObject({ status: "succeeded" });
  expect(steps(done)).toEqual([
    ...["Looking for updates", "Downloading the new version"],
  ]);
  const ready = await system.until(
    (state) => updatesIn(state)?.available?.isDownloaded && machineIn(state),
    "the download",
  );
  // Nothing says that it needs a restart, because one for another reason changes nothing.
  expect(ready.system).not.toHaveProperty("restartNeededSince");

  const restarted = await restart(seen);
  expect(restarted).toMatchObject({ status: "succeeded" });
  expect(steps(restarted)).toEqual([
    "Getting the new version ready",
    "Waiting until it's back",
    "Waiting until the apps run again",
  ]);
  const state = await system.read();
  expect(updatesIn(state)?.runs?.name).toBe("20261222");
  expect(updatesIn(state)).not.toHaveProperty("available");
  expect(machineIn(state).system?.previous?.name).toBe("20261212");
}, 40_000);

test("goes back by date, stays there, and goes on when the person wants", async () => {
  const back = { id: machineId, version: "20261212" };
  const went = await system.change("/api/machines/go-back", back);
  expect(went).toMatchObject({ status: "succeeded" });
  await system.until(
    (state) => machineIn(state).system?.restartNeededSince,
    "that a restart is needed",
  );
  await restart();
  system.publishSystems([first, second, { version: "20261224" }]);
  await check();
  const paused = await system.until(
    (state) =>
      updatesIn(state)?.available?.to === "20261224" && updatesIn(state),
    "the newest version",
  );
  expect(paused).toMatchObject({
    ...{ runs: { name: "20261212" }, pausedAt: expect.any(String) },
  });

  const resumed = await system.change("/api/machines/updates/resume", {
    id: machineId,
  });
  expect(resumed).toMatchObject({ status: "succeeded" });
  await restart();
  const now = updatesIn(await system.read());
  expect(now?.runs?.name).toBe("20261224");
  expect(now).not.toHaveProperty("pausedAt");
}, 40_000);

test("an update without a signature is an alert", async () => {
  system.publishSystems([
    { version: "20261224" },
    { version: "20261225", isUnsigned: true },
  ]);
  await check();
  await system.until(
    ({ alerts }) =>
      alerts.some(({ title }) => title.includes("isn't signed by SnakeDen")),
    "the alert",
  );
}, 20_000);

test("what somebody has changed is listed, and shown when it holds no secret", async () => {
  for (const [path, content] of [
    ["usr/etc/hosts", "127.0.0.1 localhost\n"],
    ["etc/hosts", "127.0.0.1 localhost\n192.0.2.1 nas\n"],
    ["etc/my-app.conf", "password = hunter2\n"],
    ["etc/machine-id", "1\n"],
  ] as const) {
    const file = join(system.agentFolder, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  }
  // The list is kept for a while, and a new process begins without one.
  await system.killAgent();
  system.startAgent();
  const { files } = await system.until((state) => {
    const { changedFiles } = machineIn(state).system ?? {};
    return changedFiles?.files.length ? changedFiles : undefined;
  }, "the changed files");
  expect(files).toMatchObject([
    { path: "/etc/hosts", kind: "changed", canShow: true },
    { path: "/etc/my-app.conf", kind: "added" },
  ]);
  const show = (file: string) =>
    system.get<{ diff?: string; problem?: string }>(
      `/api/machines/changed-file?${new URLSearchParams({ id: machineId, file })}`,
    );
  expect((await show(files[0]!.id)).diff).toContain("+192.0.2.1 nas");
  const refused = await show(files[1]!.id);
  expect(refused.problem).toContain("could hold a secret");
  expect((await show("nothing")).problem).toContain("as before again");
  expect(JSON.stringify(await system.read())).not.toContain("hunter2");
}, 30_000);
