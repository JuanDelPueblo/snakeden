// Runs the driver against a real Komodo in Docker. It takes about two minutes, so it only runs with
// KOMODO_TEST=1. scripts/test-komodo.ts describes the homelab that these tests expect.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { $ } from "bun";
import {
  pushConfig,
  startKomodo,
  stopKomodo,
  type TestKomodo,
  until,
} from "../../../scripts/test-komodo.ts";
import type { AppsDriver, DriverUpdate } from "../../core/drivers.ts";
import type { LogLine } from "../../core/types.ts";
import { komodoDriver } from "./index.ts";

const machines = [
  { id: "home-server", name: "Home server", komodoServer: "home" },
  { id: "cloud-server", name: "Cloud server", komodoServer: "cloud" },
  { id: "attic", name: "Attic", komodoServer: "attic" },
];

/** Runs a driver and keeps the newest value of everything that it reports. */
function watch(driver: AppsDriver) {
  const state: DriverUpdate = {};
  const connections: string[] = [];
  const stop = new AbortController();
  const done = driver.run((update) => {
    Object.assign(state, update);
    const now = update.connection?.state;
    if (now && now !== connections.at(-1)) connections.push(now);
  }, stop.signal);
  const app = (name: string) =>
    state.apps?.find(({ id }) => id === `home-server/${name}`);
  return {
    driver,
    state,
    connections,
    app,
    appIs: (name: string, expected: string, seconds?: number) =>
      until(
        `${name} to be ${expected}`,
        async () => app(name)?.state === expected,
        seconds,
      ),
    stop: async () => {
      stop.abort();
      await done;
    },
  };
}

function steps() {
  const titles: string[] = [];
  return { titles, step: (title: string) => void titles.push(title) };
}

/** The message of the problem that a change ends with. */
async function problemOf(change: Promise<void>): Promise<string> {
  try {
    await change;
  } catch (error) {
    expect(error).toHaveProperty("name", "Problem");
    return (error as Error).message;
  }
  throw new Error("The change should have failed.");
}

describe.skipIf(!process.env.KOMODO_TEST)("a real Komodo", () => {
  let komodo: TestKomodo;
  let den: ReturnType<typeof watch>;

  beforeAll(async () => {
    komodo = await startKomodo();
    den = watch(komodoDriver({ ...komodo, machines }));
    await until("the first answer", async () => den.state.apps !== undefined);
  }, 240_000);

  afterAll(async () => {
    await den?.stop();
    await stopKomodo();
  }, 60_000);

  test("machines have their state, and an unknown one is reported", async () => {
    const [cloud, home] = ["cloud-server", "home-server"].map((id) =>
      den.state.machines?.find((machine) => machine.id === id),
    );
    expect(cloud?.online).toBe(false);
    expect(home?.online).toBe(true);
    expect(home?.cpuUse).toBeWithin(0, 1.01);
    expect(home?.memory?.totalBytes).toBeGreaterThan(1e9);
    expect(home?.disk?.totalBytes).toBeGreaterThan(1e9);
    expect(Date.parse(home?.startedAt ?? "")).toBeLessThan(Date.now());

    // Komodo waits a few seconds before it sends an alert.
    for (const title of [
      "Komodo doesn't know Attic",
      "Cloud server doesn't answer",
      "Photos isn't healthy",
    ]) {
      await until(`the alert "${title}"`, async () =>
        Boolean(den.state.alerts?.some((alert) => alert.title === title)),
      );
    }
  }, 30_000);

  test("apps have names, states, links and safe actions", async () => {
    expect(den.app("jellyfin")).toMatchObject({
      name: "Jellyfin",
      description: "Films and shows",
      group: "Media",
      state: "running",
      links: [
        { label: "films.example.com", url: "https://films.example.com/" },
      ],
      actions: ["stop", "restart", "update"],
    });
    expect(den.app("media")).toMatchObject({
      name: "Media",
      links: [
        { label: "Radarr", tile: { service: "radarr" } },
        { label: "Sonarr", tile: { service: "sonarr" } },
      ],
    });
    expect(den.app("photos")?.state).toBe("unhealthy");
    expect(den.app("paperless")).toMatchObject({
      name: "Paperless-ngx",
      state: "stopped",
      actions: ["start"],
    });
    await den.appIs("crashing", "unhealthy", 10);
    expect(den.app("clock")?.updateAvailable).toBe(true);
    expect(den.app("notes")).toMatchObject({ name: "Notes", state: "running" });
    expect(den.app("dentest-by-hand")).toMatchObject({
      state: "running",
      actions: [],
    });
    expect(den.app("komodo")?.actions).toEqual(["restart"]);
    expect(den.app("traefik")?.actions).toEqual(["restart", "update"]);
  });

  test("a change by someone else shows within seconds", async () => {
    await komodo.client.execute("StopStack", { stack: "media" });
    await den.appIs("media", "stopped", 6);
    await komodo.client.execute("StartStack", {
      stack: "media",
      services: ["sonarr"],
    });
    await den.appIs("media", "partial", 6);
  }, 20_000);

  test("start, stop and restart end when they are done", async () => {
    const start = steps();
    await den.driver.changeApp("home-server/paperless", "start", start);
    expect(start.titles).toEqual([
      "Starting the app",
      "Checking that it keeps running",
    ]);
    await den.appIs("paperless", "running", 3);
    await den.driver.changeApp("home-server/notes", "restart", steps());
    await den.driver.changeApp("home-server/notes", "stop", steps());
    await den.appIs("notes", "stopped", 3);
  }, 60_000);

  test("an update downloads and starts the new version", async () => {
    const update = steps();
    await den.driver.changeApp("home-server/clock", "update", update);
    expect(update.titles).toEqual([
      "Downloading the new version",
      "Starting the new version",
      "Checking that it keeps running",
    ]);
    const version =
      await $`docker inspect dentest-clock-clock-1 --format ${'{{index .Config.Labels "version"}}'}`.text();
    expect(version.trim()).toBe("2");
    await until(
      "the update to disappear",
      async () => den.app("clock")?.updateAvailable === false,
    );
  }, 60_000);

  test("a failed change says why", async () => {
    const crash = den.driver.changeApp(
      "home-server/crashing",
      "restart",
      steps(),
    );
    expect(await problemOf(crash)).toBe(
      "Crashing started, but keeps stopping again. It says: The settings file is missing",
    );
    const missing = den.driver.changeApp(
      "home-server/missing",
      "start",
      steps(),
    );
    expect(await problemOf(missing)).toMatch(
      /^Couldn't start Missing\. .*dentest-missing:latest: not found$/,
    );
  }, 60_000);

  test("a log is followed without losing or repeating a line", async () => {
    const stop = new AbortController();
    const lines: LogLine[] = [];
    let batches = 0;
    for await (const batch of den.driver.appLogs(
      "home-server/talker",
      20,
      stop.signal,
    )) {
      if (batches === 0) expect(batch).toHaveLength(20);
      lines.push(...batch);
      if (++batches === 5) {
        const abortedAt = Date.now();
        setTimeout(() => stop.abort(), 0);
        stop.signal.addEventListener("abort", () => {
          expect(Date.now() - abortedAt).toBeLessThan(100);
        });
      }
    }
    expect(batches).toBeLessThanOrEqual(6);
    for (const service of ["first", "second"]) {
      const own = lines.filter((line) => line.service === service);
      const numbers = own.map(({ text }) => Number(text.replace("line ", "")));
      expect(numbers.length).toBeGreaterThan(200);
      expect(numbers).toEqual(numbers.map((_, i) => numbers[0]! + i));
      expect(
        own.every(
          ({ stream }, i) => (stream === "stderr") === (numbers[i]! % 3 === 0),
        ),
      ).toBe(true);
      expect(own.every(({ at }) => at !== undefined)).toBe(true);
    }
  }, 30_000);

  test("automations run with their own steps and their own errors", async () => {
    expect(den.state.automations).toContainEqual(
      expect.objectContaining({
        id: "procedure/nightly-restart",
        name: "Nightly restart",
        schedule: "Every day at 04:00",
        nextRunAt: expect.stringContaining("T04:00:00"),
        disruptive: true,
      }),
    );
    expect(den.state.automations).toContainEqual(
      expect.objectContaining({
        id: "action/check-certificates",
        lastRun: {
          at: expect.any(String),
          succeeded: false,
          problem: "The certificate ends in 3 days",
        },
      }),
    );

    const run = steps();
    await den.driver.runAutomation("procedure/nightly-restart", run);
    expect(run.titles).toEqual(["Starting", "Wait a moment", "Restart clock"]);
    for (const id of ["action/check-certificates", "procedure/weekly-check"]) {
      expect(await problemOf(den.driver.runAutomation(id, steps()))).toEndWith(
        "failed. The certificate ends in 3 days",
      );
    }
  }, 30_000);

  test("config changes are listed, applied and looked for", async () => {
    const source = () => den.state.configSources?.[0];
    expect(source()?.commit?.message).toBe(
      "Rename Paperless and add bookmarks",
    );
    expect(
      source()?.changes.map(({ kind, title }) => `${kind} ${title}`),
    ).toEqual([
      "change Paperless-ngx on Home server",
      "add Bookmarks on Home server",
    ]);
    expect(source()?.changes[0]?.diff).toContain(
      "+    labels: { homepage.name: Paperless }",
    );

    const commit = source()?.commit?.id;
    expect(
      await problemOf(
        den.driver.applyConfig("home-config", "0000000", steps()),
      ),
    ).toStartWith("Git has newer changes.");
    expect(source()?.changes).toHaveLength(2);
    await den.driver.applyConfig("home-config", commit, steps());
    await until("no changes", async () => source()?.changes.length === 0);
    await until("bookmarks", async () => den.app("bookmarks") !== undefined);

    await pushConfig(`[[variable]]\nname = "COLOUR"\nvalue = "blue"\n`);
    await komodo.client.write("UpdateResourceSync", {
      id: "home-config",
      config: { include_variables: true },
    });
    // Komodo answers from its last look at Git when that is less than five seconds old.
    await Bun.sleep(5000);
    // The commit that everybody saw until now is no longer the newest one.
    expect(
      await problemOf(den.driver.applyConfig("home-config", commit, steps())),
    ).toStartWith("Git has newer changes.");
    await den.driver.checkConfig("home-config");
    expect(source()?.checkedAt).toBeDefined();
    await until("the variable", async () =>
      Boolean(
        source()?.changes.some(({ title }) => title === "Variable COLOUR"),
      ),
    );
  }, 30_000);

  test("an app without containers keeps its name in a new den", async () => {
    await komodo.client.execute_and_poll("DestroyStack", {
      stack: "jellyfin",
    });
    const other = watch(komodoDriver({ ...komodo, machines }));
    await other.appIs("jellyfin", "stopped");
    expect(other.app("jellyfin")).toMatchObject({
      name: "Jellyfin",
      links: [{ url: "https://films.example.com/" }],
    });
    await other.driver.changeApp("home-server/jellyfin", "start", steps());
    await other.appIs("jellyfin", "running", 10);
    await other.stop();
  }, 60_000);

  test("Komodo can restart itself, and the den finds it again", async () => {
    const before = den.connections.length;
    await den.driver.changeApp("home-server/komodo", "restart", steps());
    await until("the den to connect again", async () =>
      den.connections.slice(before).join().endsWith("failed,connected"),
    );
    await den.appIs("komodo", "running", 30);
  }, 90_000);

  test("a wrong key and a wrong address are explained", async () => {
    const wrongKey = watch(komodoDriver({ ...komodo, key: "K_no", machines }));
    const nothing = { ...komodo, url: "http://127.0.0.1:9", machines };
    const wrongUrl = watch(komodoDriver(nothing));
    const failed = async () =>
      [wrongKey, wrongUrl].every(
        ({ state }) => state.connection?.state === "failed",
      );
    await until("both to fail", failed);
    expect(wrongKey.state.connection?.problem).toStartWith(
      "Komodo doesn't accept the key.",
    );
    expect(wrongUrl.state.connection?.problem).toStartWith(
      "Komodo doesn't answer.",
    );
    await Promise.all([wrongKey.stop(), wrongUrl.stop()]);
  }, 20_000);
});
