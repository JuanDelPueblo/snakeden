// The Debian of a machine gets updates, and goes back to the system from before them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { DenState, Operation } from "./core/types.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const wiki = `services:
  web:
    image: wiki:1.0.0
    restart: unless-stopped
`;
const openssl = {
  ...{ name: "openssl", from: "3.5.1-1", to: "3.5.1-1+deb13u1" },
  isSecurity: true,
};

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem({
    [`${machineId}/machine.toml`]: "",
    [`${machineId}/wiki/compose.yaml`]: wiki,
  });
  await system.join();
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
async function restart(): Promise<Operation> {
  const { bootId } = machineIn(await system.read()).system!;
  const id = await system.begin("/api/machines/restart", {
    ...{ id: machineId, seen: bootId, apps: [`${machineId}/wiki`] },
  });
  await system.agentEnded();
  system.startAgent();
  return await system.endOf(id);
}

test("the updates that wait are installed, and start with the restart", async () => {
  system.offerUpdates([openssl]);
  expect((await check()).status).toBe(204);
  const { debian } = await system.until(
    (state) => (updatesIn(state)?.debian?.count ? updatesIn(state) : undefined),
    "the updates",
  );
  expect(debian).toMatchObject({ waiting: [openssl], canInstall: true });

  const done = await system.change("/api/machines/updates/install", {
    ...{ id: machineId, seen: debian!.id },
  });
  expect(done).toMatchObject({ status: "succeeded" });
  expect(done.packages?.changed).toMatchObject([{ name: "openssl" }]);
  const ready = await system.until(
    (state) =>
      machineIn(state).system?.restartNeededSince
        ? machineIn(state)
        : undefined,
    "that a restart is needed",
  );
  expect(ready.system?.updates?.debian?.count).toBe(0);
  expect(ready.system?.previous?.name ?? "").toStartWith("Debian of ");

  const restarted = await restart();
  expect(restarted).toMatchObject({ status: "succeeded" });
  expect(steps(restarted)).toContain("Waiting until the apps run again");
  expect(machineIn(await system.read()).system).not.toHaveProperty(
    "restartNeededSince",
  );
}, 40_000);

test("goes back to the system from before, where the update waits again", async () => {
  const { previous } = machineIn(await system.read()).system!;
  const went = await system.change("/api/machines/go-back", {
    ...{ id: machineId, seen: previous!.id },
  });
  expect(went).toMatchObject({ status: "succeeded" });
  await system.until(
    (state) => machineIn(state).system?.restartNeededSince,
    "that a restart is needed",
  );
  await restart();
  await check();
  await system.until(
    (state) => updatesIn(state)?.debian?.count === 1,
    "the update again",
  );
}, 40_000);
