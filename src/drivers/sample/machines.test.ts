import { expect, test } from "bun:test";
import { startDen } from "../../core/den.ts";
import type { Problem, Progress } from "../../core/drivers.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { sampleHomelab } from "./index.ts";

test("the pretend machines refuse what a person hasn't seen", async () => {
  const stopping = new AbortController();
  const { care, ...systems } = sampleHomelab("homelab", 0.001);
  const den = startDen(
    { ...systems, database: openTestDatabase() },
    stopping.signal,
  );
  care.start(den, stopping.signal);
  await Bun.sleep(50);
  const garage = () =>
    den.state.read().machines.find(({ id }) => id === "garage-server");
  const progress: Progress = { step() {} };
  const { bootId } = garage()!.system!;
  const apps = ["garage-server/frigate", "garage-server/duplicati"];
  const refusals = await Promise.all(
    [
      care.installUpdates("garage-server", "older", progress),
      care.goBack("garage-server", "older", progress),
      care.restart("garage-server", "older", apps, progress),
      care.restart("garage-server", bootId, apps.slice(1), progress),
    ].map((one) =>
      one.then(
        () => 200,
        ({ status }: Problem) => status,
      ),
    ),
  );
  expect(refusals).toEqual([409, 409, 409, 409]);
  expect(() => care.invite({ name: "garage SERVER" })).toThrow("already");

  await care.installUpdates("garage-server", "waiting", progress);
  // One of its apps needs a hand, but the machine is back with the updates installed.
  await expect(
    care.restart("garage-server", bootId, apps, progress),
  ).rejects.toThrow("Open the app to see why.");
  await Bun.sleep(150);
  expect(garage()).toMatchObject({
    online: true,
    system: { updates: { debian: { count: 0 } } },
  });
  expect(garage()!.system!.restartNeededSince).toBeUndefined();

  // Its apps still run.
  await care.expel("garage-server");
  expect(garage()).toBeUndefined();
  const { apps: left } = den.state.read();
  expect(left.some(({ machineId }) => machineId === "garage-server")).toBe(
    false,
  );
  stopping.abort();
});
