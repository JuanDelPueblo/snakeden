// A machine joins that Git has never heard of.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem({
    "elsewhere/machine.toml": "",
    "elsewhere/wiki/compose.yaml":
      "services: { web: { image: wiki:1.0.0, restart: unless-stopped } }\n",
  });
  await system.join();
  system.startAgent();
}, 30_000);
afterAll(() => system.stop());

test("saving its key in Git makes it a machine that can have apps", async () => {
  const { publicKey } = await system.until(
    ({ machines }) => machines[0]?.missingKey,
    "the key that Git doesn't have",
  );
  const before = await system.github.log();
  const known = await system.post("/api/machines/save-key", {
    ...{ id: machineId, publicKey },
  });
  expect(known.status).toBe(204);
  expect(await system.github.log()).toHaveLength(before.length + 1);
  expect(await system.github.file(".sops.yaml")).toContain(publicKey);
  const settings = await system.github.file(`${machineId}/machine.toml`);
  expect(settings).toMatch(/^# .+\n$/);
  const state = await system.until(
    (state) => !state.machines[0]!.missingKey && state,
    "the key in Git",
  );
  expect(state.configSources[0]).toMatchObject({ changes: [] });
  expect(state.configSources[0]).not.toHaveProperty("problem");
}, 30_000);
