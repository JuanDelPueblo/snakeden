import { expect, test } from "bun:test";
import { startDen } from "../../core/den.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { startUpdate } from "../../features/apps/update-app.ts";
import { sampleHomelab } from "./index.ts";

function startSample() {
  const stopping = new AbortController();
  const { care, trouble, ...systems } = sampleHomelab("homelab", 0.001);
  const den = startDen(
    { ...systems, database: openTestDatabase() },
    stopping.signal,
  );
  care.start(den, stopping.signal);
  const find = (id: string) => den.state.find("apps", id)!.entry;
  /** Waits for the end of an update to the version that is proposed. */
  async function update(id: string) {
    const app = find(id);
    const version = den.state.findUpdate(app, app.updates![0]!.id)!;
    const { id: operation } = startUpdate(den, app, version);
    for (;;) {
      const now = den.operations
        .page({ targetId: id })
        .operations.find((one) => one.id === operation)!;
      if (now.status !== "running") return now;
      await Bun.sleep(5);
    }
  }
  return { den, trouble, find, update, stop: () => stopping.abort() };
}

test("an update that fails puts everything back, and works the next time", async () => {
  const { den, trouble, find, update, stop } = startSample();
  await Bun.sleep(50);
  const id = "home-server/jellyfin";
  const file = "example/homelab@main:home-server/jellyfin/compose.yaml";
  const read = async () =>
    (await den.state.updatesDriver()!.readFiles([file]))[0]!.text;
  const before = await read();
  const { image } = find(id).services[0]!;

  trouble.failNextUpdate();
  const failed = await update(id);
  expect(failed.status).toBe("failed");
  expect(failed.problem).toContain("The previous version is running again");
  expect(failed.appRecovered).toBe(true);
  expect(failed.steps.slice(-2)).toEqual([
    { title: "Waiting until it's healthy", status: "failed" },
    { title: "Going back to the version before", status: "succeeded" },
  ]);
  expect(find(id)).toMatchObject({ state: "running", services: [{ image }] });
  expect(find(id).updates).toMatchObject([{ failedBefore: true }]);
  expect(await read()).toBe(before);

  expect((await update(id)).status).toBe("succeeded");
  expect(find(id).services[0]!.image).toEndWith(":10.11.5");
  expect(await read()).toContain(":10.11.5");
  stop();
});

test("a machine that goes off takes its apps along, and they come back with it", async () => {
  const { den, trouble, find, stop } = startSample();
  await Bun.sleep(50);
  const machine = () =>
    den.state.read().machines.find(({ id }) => id === trouble.machine.id)!;
  const connection = () =>
    den.state
      .read()
      .connections.find(({ id }) => id.endsWith(`:${trouble.machine.id}`))!;
  const app = "garage-server/frigate";

  trouble.takeOffline();
  await Bun.sleep(50);
  expect(machine().online).toBe(false);
  expect(connection().state).toBe("failed");
  expect(find(app)).toMatchObject({ state: "unknown", actions: [] });
  const { driver } = den.state.find("apps", app)!;
  await expect(driver.changeApp(app, "restart", { step() {} })).rejects.toThrow(
    "doesn't answer",
  );

  trouble.bringBack();
  await Bun.sleep(50);
  const restart = driver.changeApp(app, "restart", { step() {} });
  trouble.takeOffline();
  await expect(restart).rejects.toThrow("doesn't answer");
  expect(find(app).state).toBe("unknown");

  trouble.bringBack();
  await Bun.sleep(50);
  expect(machine()).toMatchObject({ online: true });
  expect(machine().offlineSince).toBeUndefined();
  expect(connection().state).toBe("connected");
  expect(find(app).state).toBe("running");
  stop();
});
