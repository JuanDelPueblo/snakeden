// The disk of a machine gets full, and the machine makes room by itself.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const wiki = (version: number) => ({
  [`${machineId}/wiki/compose.yaml`]: `services:
  web:
    image: wiki:${version}.0.0
    restart: unless-stopped
`,
});

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem({ [`${machineId}/machine.toml`]: "", ...wiki(1) });
  await system.join();
  system.startAgent();
}, 20_000);
afterAll(() => system.stop());

test("old snapshots go when the disk is full, and the history says so", async () => {
  for (const version of [1, 2, 3, 4]) {
    if (version > 1) {
      await system.github.push("main", wiki(version));
      await system.post("/api/config/check", { id: `agent:${machineId}` });
    }
    await system.until(
      ({ configSources: [one] }) => one?.changes.length === 1,
      `version ${version} in Git`,
    );
    const done = await system.change(
      "/api/config/apply",
      await system.applyAll(),
    );
    expect(done).toMatchObject({ status: "succeeded" });
  }
  await system.until(
    (state) => system.app("wiki")(state)?.earlier?.length === 3,
    "the snapshots",
  );
  writeFileSync(join(system.agentFolder, "disk-is-full"), "");
  const entry = await system.until(
    ({ operations }) =>
      operations.find(({ action }) => action === "make-space"),
    "the entry in the history",
  );
  expect(entry).toMatchObject({
    status: "succeeded",
    outcome:
      "Removed 2 old snapshots on Home server, because its disk was almost full",
  });
  await system.until(
    (state) => system.app("wiki")(state)?.earlier?.length === 1,
    "the one that stays",
  );
  // There is nothing more to remove, so nothing more happens.
  await Bun.sleep(500);
  const { operations } = await system.read();
  const all = operations.filter(({ action }) => action === "make-space");
  expect(all).toHaveLength(1);
}, 60_000);
