// Runs the driver against a real Komodo in Docker. It takes about two minutes, so it only runs with
// KOMODO_TEST=1. scripts/test-komodo.ts describes the homelab that these tests expect.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { KomodoClient } from "komodo_client";
import {
  komodoNetwork,
  limitedKey,
  publicUrl,
  pushConfig,
  pushShelfImage,
  serveRepo,
  shelfFile,
  startKomodo,
  stopKomodo,
  type TestKomodo,
  until,
} from "../../../scripts/test-komodo.ts";
import {
  type AppsDriver,
  type DriverUpdate,
  type NewVersion,
  type ProposedUpdate,
} from "../../core/drivers.ts";
import { startDen } from "../../core/den.ts";
import { MachineList } from "../../core/machine-list.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { LogLine, Operation } from "../../core/types.ts";
import { appsApi } from "../../features/apps/api.ts";
import {
  settingsApi,
  type SettingsFile,
} from "../../features/apps/settings-api.ts";
import { fakeGithub, token } from "../github/fake-github.ts";
import { githubDriver } from "../github/index.ts";
import {
  offeredPeripheryKey,
  type Place,
  peripheryKey,
  removePeriphery,
  peripheryVersion,
  startPeriphery,
  updatePeriphery,
  usePeripheryKey,
} from "../../helper/periphery.ts";
import { komodoDriver } from "./index.ts";
import { komodoServers } from "./servers.ts";

const machines = [
  { id: "home-server", name: "Home server", komodoServer: "home" },
  { id: "cloud-server", name: "Cloud server", komodoServer: "cloud" },
  { id: "attic", name: "Attic", komodoServer: "attic" },
];

/** Runs a driver and keeps the newest value of everything that it reports. */
function watch(driver: AppsDriver) {
  const state: DriverUpdate = {};
  let reports = 0;
  const stop = new AbortController();
  const done = driver.run((update) => {
    Object.assign(state, update);
    reports++;
  }, stop.signal);
  const app = (name: string) =>
    state.apps?.find(({ id }) => id === `home-server/${name}`);
  return {
    driver,
    state,
    /** How often the driver has said something. */
    reports: () => reports,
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
    expect(home?.disks?.[0]?.usage.totalBytes).toBeGreaterThan(1e9);
    expect(Date.parse(home?.startedAt ?? "")).toBeLessThan(Date.now());

    // Komodo waits a few seconds before it sends an alert.
    for (const title of [
      "Komodo doesn't know Attic",
      "Couldn't load the apps on Cloud server",
      "Server in Photos isn't healthy",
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
  }, 20_000);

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
      "Starting",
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
      /dentest-missing:latest: not found$/,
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
      expect(await problemOf(den.driver.runAutomation(id, steps()))).toBe(
        "The certificate ends in 3 days",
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

  test("a version that waits in Git is merged, fetched, started and checked", async () => {
    const path = "shelf/compose.yaml";
    const repo = { name: "home/apps", provider: "git" };
    const github = await fakeGithub(
      repo.name,
      { [path]: shelfFile("1.0") },
      (folder) => serveRepo(folder, "apps"),
    );
    await pushShelfImage("1.0");
    const source = { git_provider: "git", git_https: false, repo: repo.name };
    await komodo.client.write("CreateStack", {
      name: "shelf",
      config: {
        ...source,
        server_id: "home",
        run_directory: "shelf",
        project_name: "dentest-shelf",
      },
    });
    await komodo.client.execute_and_poll("DeployStack", { stack: "shelf" });
    // The same file by way of a linked repository, and without a folder to run in.
    await komodo.client.write("CreateRepo", { name: "apps", config: source });
    await komodo.client.write("CreateStack", {
      name: "linked",
      config: {
        server_id: "home",
        linked_repo: "apps",
        file_paths: ["./other/compose.yaml"],
      },
    });

    const own = watch(komodoDriver({ ...komodo, machines, repo }));
    const updates = githubDriver(
      {
        repo: repo.name,
        token,
        bot: "renovate[bot]",
        database: openTestDatabase(),
        api: github.api,
      },
      50,
    );
    let proposed: ProposedUpdate[] = [];
    const stop = new AbortController();
    const done = updates.run((update) => {
      proposed = update.updates ?? proposed;
    }, stop.signal);

    const image = async () =>
      (
        await $`docker inspect dentest-shelf-shelf-1 --format ${"{{.Config.Image}}"}`.text()
      ).trim();
    /** Proposes a version and returns what installs it, as the den does. */
    const propose = async (number: number, version: string, more = "") => {
      await github.propose(number, {
        files: { [path]: shelfFile(version) + more },
      });
      const id = `${repo.name}#${number}`;
      const install = async (
        progress: ReturnType<typeof steps>,
        undeployed?: string,
      ) => {
        const update = proposed.find((one) => one.id === id)!;
        const next: NewVersion = {
          files: update.files,
          images: update.images,
          undeployed,
          accept: () => updates.acceptUpdate(update, progress),
          arrived: () => updates.updateArrived(id),
        };
        await own.driver.changeApp(
          "home-server/shelf",
          "update",
          progress,
          next,
        );
      };
      return { id, install };
    };
    const isKnown = async (id: string) => {
      // The driver looks at GitHub again after each try to accept something.
      const nothing = { id: `${repo.name}#0`, commit: "", files: [] };
      await updates.acceptUpdate(nothing, steps()).catch(() => {});
      await until(id, async () => proposed.some((one) => one.id === id));
    };

    try {
      await own.appIs("shelf", "running", 30);
      expect(
        own.state.appFiles?.toSorted((a, b) => a.appId.localeCompare(b.appId)),
      ).toMatchObject([
        {
          appId: "home-server/linked",
          files: ["home/apps@main:other/compose.yaml"],
        },
        { appId: "home-server/shelf", files: [`home/apps@main:${path}`] },
      ]);

      // Nobody has published this image yet, so the update fails after the merge.
      const second = await propose(1, "2.0");
      await isKnown(second.id);
      expect(await problemOf(second.install(steps()))).toMatch(
        /^Git has the new version, but Shelf doesn't run it yet\. .*not found/s,
      );
      expect(await image()).toEndWith("dentest-shelf:1.0");
      expect(proposed).toMatchObject([{ id: second.id, accepted: true }]);

      await pushShelfImage("2.0");
      const again = steps();
      await second.install(again);
      expect(again.titles).toEqual([
        "Waiting until the new version arrives",
        "Downloading the new version",
        "Starting the new version",
        "Checking that it's healthy",
      ]);
      expect(github.mergeBodies).toHaveLength(1);
      expect(await image()).toEndWith("dentest-shelf:2.0");
      expect(proposed).toEqual([]);

      // Somebody changes a setting in Git, and nobody installs it.
      const label = "    labels: { note: new }\n";
      await github.push("main", { [path]: shelfFile("2.0") + label });
      const undeployed = () =>
        own.state.appFiles?.find(({ appId }) => appId === "home-server/shelf")
          ?.undeployed;
      await until("the driver to find the setting", async () => {
        await own.driver.checkFiles("home-server/shelf");
        return undeployed() !== undefined;
      });
      expect(undeployed()?.files).toMatchObject([
        { path, diff: expect.stringContaining("+    labels: { note: new }") },
      ]);
      await pushShelfImage("2.1", "RUN touch /broken");
      const broken = await propose(2, "2.1", label);
      await isKnown(broken.id);
      expect(await problemOf(broken.install(steps()))).toBe(
        "Git has other changes for Shelf by now. Look at them and try again.",
      );
      expect(github.mergeBodies).toHaveLength(1);
      expect(
        await problemOf(broken.install(steps(), undeployed()?.id)),
      ).toStartWith("Shelf runs the new version, but isn't healthy.");
      await until(
        "the setting to be installed",
        async () => undeployed() === undefined,
      );
      expect(proposed).toEqual([]);

      // The app gets its files from somewhere else by now, so nothing may be merged.
      const moved = await propose(3, "2.2", label);
      await isKnown(moved.id);
      await komodo.client.write("UpdateStack", {
        id: "shelf",
        config: { run_directory: "elsewhere" },
      });
      expect(await problemOf(moved.install(steps()))).toContain(
        "isn't made from this file",
      );
      expect(github.mergeBodies).toHaveLength(2);
    } finally {
      stop.abort();
      await done;
      await own.stop();
      await github.stop();
    }
  }, 300_000);

  test("new settings go to Git and into the app, also by way of a den that starts in between", async () => {
    const path = "desk/compose.yaml";
    const repo = { name: "home/settings", provider: "git" };
    const compose = (more = "", version = "1.0") =>
      shelfFile(version).replace("name: dentest-shelf", "name: dentest-desk") +
      more;
    const settings = (value: string) => `    environment:\n      A: ${value}\n`;
    const github = await fakeGithub(
      repo.name,
      { [path]: compose(settings("one")), "other.txt": "" },
      (folder) => serveRepo(folder, "settings"),
    );
    await pushShelfImage("1.0");
    await komodo.client.write("CreateStack", {
      name: "desk",
      config: {
        git_provider: "git",
        git_https: false,
        repo: repo.name,
        server_id: "home",
        run_directory: "desk",
        project_name: "dentest-desk",
      },
    });
    await komodo.client.execute_and_poll("DeployStack", { stack: "desk" });
    // SnakeDen's own user can't write, and Komodo hides secrets from such a user.
    const key = await limitedKey(komodo.client);
    await komodo.client.write("CreateVariable", {
      name: "DESK_PIN",
      value: "pin-4711",
      is_secret: true,
    });

    const database = openTestDatabase();
    const id = "home-server/desk";
    /** A whole den, as `start` makes it, without its web server. */
    function startOwnDen() {
      const stop = new AbortController();
      const den = startDen(
        {
          machines: new MachineList(
            machines.map((one) => ({ ...one, system: "debian" as const })),
          ),
          database,
          drivers: [
            komodoDriver({ ...komodo, ...key, machines, repo }),
            githubDriver(
              {
                repo: repo.name,
                token,
                bot: "renovate[bot]",
                database,
                api: github.api,
              },
              50,
            ),
          ],
        },
        stop.signal,
      );
      const routes = { ...settingsApi(den), ...appsApi(den) };
      const post = async (path: keyof typeof routes, body: object) => {
        const request = new Request("http://den", {
          method: "POST",
          body: JSON.stringify({ id, ...body }),
        });
        const answer = await routes[path]!.POST!(request, undefined as never);
        const operation = (await answer.json()) as Operation;
        const find = () =>
          den.state.read().operations.find((one) => one.id === operation.id)!;
        await until(
          "the change to end",
          async () => find().status !== "running",
          120,
        );
        return find();
      };
      return {
        app: () => den.state.read().apps.find((one) => one.id === id),
        post,
        stop: () => stop.abort(),
        save: async (text: string, otherChanges?: string) => {
          const request = new Request(`http://den?id=${id}`);
          const answer = await routes["/api/apps/settings"]!.GET!(
            request,
            undefined as never,
          );
          const { files } = (await answer.json()) as { files: SettingsFile[] };
          const [{ file, version: seen }] = files as [SettingsFile];
          return post("/api/apps/settings", {
            files: [{ file, seen, text }],
            otherChanges,
          });
        },
      };
    }
    const environment = async () =>
      (
        await $`docker inspect dentest-desk-shelf-1 --format ${"{{.Config.Env}}"}`.text()
      ).trim();
    const count = async () => (await github.log()).length;

    let own = startOwnDen();
    try {
      await until("the app", async () => Boolean(own.app()?.settingsInGit), 40);
      // Someone deploys the app right before the commit. For five seconds, Periphery then starts it from
      // that copy, although Core has seen the new commit.
      let isDeployed = false;
      github.intercept((name, go) => {
        if (!name.startsWith("PUT") || isDeployed) return undefined;
        isDeployed = true;
        // Core looked at Git just now, and must look again as soon as the commit is there.
        return Bun.sleep(3500)
          .then(() =>
            komodo.client.execute_and_poll("DeployStack", { stack: "desk" }),
          )
          .then(go);
      });
      const first = await own.save(compose(settings("pin-4711")));
      github.intercept(() => undefined);
      expect(first).toMatchObject({
        status: "succeeded",
        title: "Change the settings of Desk",
      });
      const again = [
        "Waiting until the new settings arrive",
        "Starting it with the new settings",
      ];
      expect(first.steps.map((step) => step.title)).toEqual([
        "Saving the new settings",
        ...again,
        ...again,
        "Checking that it's healthy",
      ]);
      expect(await environment()).toContain("A=pin-4711");
      expect((await github.log())[0]).toBe("Change the settings of Desk");
      const limited = KomodoClient(komodo.url, {
        type: "api-key",
        params: key,
      });
      const { info } = await limited.read("GetStack", { stack: "desk" });
      // So the files alone couldn't have told that the settings arrived.
      expect(info?.remote_contents?.[0]?.contents).toContain("A: <DESK_PIN>");
      expect(own.app()?.updates).toBeUndefined();

      // Another commit for something else comes at the same moment.
      let isPushed = false;
      github.intercept((name, go) => {
        if (!name.startsWith("PUT") || isPushed) return undefined;
        isPushed = true;
        return go().then(async (answer) => {
          await github.push("main", { "other.txt": "changed" });
          return answer;
        });
      });
      expect(await own.save(compose(settings("three")))).toMatchObject({
        status: "succeeded",
      });
      github.intercept(() => undefined);
      expect(await environment()).toContain("A=three");

      // Someone else changes the same file, which nobody has seen here yet.
      const theirs = compose(`${settings("three")}    stop_grace_period: 1s\n`);
      await github.push("main", { [path]: theirs });
      const mine = theirs.replace("three", "four");
      const commits = await count();
      const refused = await own.save(mine).catch((error: Error) => error);
      expect(
        refused instanceof Error ? refused.message : refused.problem,
      ).toContain("Git has other changes for Desk by now");
      expect(await count()).toBe(commits);
      const others = () => own.app()?.settingsInGit?.otherChanges;
      await until("the other changes", async () => others() !== undefined);
      expect(await own.save(mine, others()?.id)).toMatchObject({
        status: "succeeded",
      });
      expect(await environment()).toContain("A=four");
      await until("a clean state", async () => others() === undefined);

      // Komodo can't fetch new settings while its way to Git is broken.
      const move = (from: string, to: string) =>
        $`docker exec dentest-komodo-git-1 mv /git/home/${from} /git/home/${to}`.quiet();
      await move("settings", "gone");
      // It answers from its last look for five seconds.
      await Bun.sleep(6000);
      const saved = await count();
      expect(await own.save(mine.replace("four", "lost"))).toMatchObject({
        status: "failed",
        problem: expect.stringContaining("Komodo can't read the files of Desk"),
      });
      expect(await count()).toBe(saved);
      await move("gone", "settings");
      await Bun.sleep(6000);

      // Nobody has published this image, so Git has something that can't start.
      const next = mine.replace("four", "five").replace(":1.0", ":3.0");
      expect(await own.save(next)).toMatchObject({
        status: "failed",
        problem: expect.stringMatching(
          /^Git has the new settings, but Desk isn't using them yet\. .*not found/s,
        ),
      });
      expect(await environment()).toContain("A=four");
      own.stop();
      own = startOwnDen();
      const waiting = () => own.app()?.updates?.find((one) => one.settings);
      await until("the new den", async () => waiting() !== undefined, 40);
      // Its own settings aren't something else that Git has.
      await Bun.sleep(3000);
      expect(own.app()?.otherChanges).toBeUndefined();
      expect(others()).toBeUndefined();

      await pushShelfImage("3.0");
      const before = await count();
      const { id: update, commit } = waiting()!;
      expect(
        await own.post("/api/apps/action", {
          action: "update",
          update: { id: update, commit },
        }),
      ).toMatchObject({
        status: "succeeded",
        title: "Change the settings of Desk",
      });
      expect(await environment()).toContain("A=five");
      expect(await count()).toBe(before);
      await until("the end of it", async () => waiting() === undefined);

      github.protect("Changes must be made through a pull request.");
      expect(await own.save(compose(settings("six")))).toMatchObject({
        status: "failed",
        problem: expect.stringContaining("The rules of the repository"),
      });
    } finally {
      own.stop();
      await github.stop();
    }
  }, 300_000);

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
    await den.driver.changeApp("home-server/komodo", "restart", steps());
    const before = den.reports();
    // The driver may not notice a quick restart, and a request that was under way can hang for 30 seconds.
    await until(
      "news after the restart",
      async () =>
        den.reports() > before && den.state.connection?.state === "connected",
      45,
    );
    await den.appIs("komodo", "running", 30);
  }, 90_000);

  test("a machine joins with the limited key, runs an app and leaves", async () => {
    const { user_id, ...key } = await limitedKey(komodo.client, "joiner");
    const access = { url: komodo.url, ...key };
    const host = komodoServers(access);
    expect(await host.problem()).toBe(
      'SnakeDen isn\'t allowed to add servers in Komodo. Open Settings, Users and joiner there, and turn on "Create Server Permission".',
    );
    await komodo.client.write("UpdateUserBasePermissions", {
      user_id,
      create_servers: true,
    });
    expect(await host.problem()).toBeUndefined();

    const folder = await mkdtemp(join(tmpdir(), "dentest-"));
    const place: Place = {
      root: join(folder, "komodo"),
      container: "dentest-joined",
      certificates: join(folder, "certificates"),
      patienceMs: 60_000,
    };
    const list = [...machines];
    const machine = {
      id: "loft",
      name: "Loft",
      komodoServer: "loft",
      joined: true as const,
    };
    const den = watch(komodoDriver({ ...access, machines: list }));
    const loft = () => den.state.machines?.find(({ id }) => id === "loft");
    const aboutLoft = () =>
      den.state.alerts?.filter(({ title }) => title.includes("Loft"));
    try {
      await until("the first answer", async () => den.state.apps !== undefined);
      // One that is already there belongs to someone else.
      await expect(host.prepare("cloud", "MCow")).rejects.toThrow(
        "Komodo has another server called cloud.",
      );
      await host.remove("cloud");
      const names = async () =>
        (await komodo.client.read("ListServers", {})).map(({ name }) => name);
      expect(await names()).toContain("cloud");

      list.push(machine);
      den.driver.machinesChanged?.();
      const publicKey = await peripheryKey(place);
      expect(await peripheryKey(place)).toBe(publicKey);
      const told = await host.prepare("loft", publicKey);
      expect(told.coreUrl).toBe(publicUrl);
      // The command ran twice.
      expect(await host.prepare("loft", publicKey)).toEqual(told);
      const own = { ...told, coreUrl: "http://core:9120" };
      await expect(startPeriphery(own, place)).rejects.toThrow(
        "This machine already has a Periphery in the container dentest-komodo-periphery-1.",
      );
      expect(aboutLoft()).toEqual([]);
      expect(loft()).toBeUndefined();

      const beside = { ...place, besideOthers: true as const };
      const start = async () => {
        const before = await containerId();
        const started = startPeriphery(own, beside);
        await until("its container", async () => {
          const id = await containerId();
          return id !== "" && id !== before;
        });
        await $`docker network connect ${komodoNetwork} dentest-joined`.quiet();
        await started;
      };
      const containerId = () =>
        $`docker ps -q --no-trunc --filter name=^dentest-joined$`.text();
      await start();
      await until("the machine", async () => loft()?.online === true, 30);
      expect(aboutLoft()).toEqual([]);

      // Komodo changes the key, and the machine asks for its place again.
      await komodo.client.write("RotateServerKeys", { server: "loft" });
      const nextKey = await peripheryKey(place);
      expect(nextKey).not.toBe(publicKey);
      await host.prepare("loft", nextKey);
      await start();
      await until("the machine again", async () => loft()?.online === true, 30);
      // The den can still show what it knew before, and Komodo takes a moment to notice the new line.
      const { client: admin } = komodo;
      await until(
        "Komodo to see it",
        async () =>
          (await admin.read("GetServerState", { server: "loft" })).status ===
          "Ok",
      );
      await expect(host.prepare("loft", publicKey)).rejects.toThrow(
        "Another machine is connected to Komodo as loft.",
      );

      // It was removed here and joins anew, while the old program still runs with the old key.
      await host.remove("loft");
      const newKey = await offeredPeripheryKey({ renew: true }, place);
      expect(newKey).not.toBe(nextKey);
      await host.prepare("loft", newKey);
      usePeripheryKey(place);
      await start();
      await until("the machine anew", async () => loft()?.online === true, 30);

      const { client } = komodo;
      await client.write("CreateStack", {
        name: "loft-app",
        config: {
          server_id: "loft",
          project_name: "dentest-loft",
          auto_pull: false,
          file_contents:
            "services:\n  web:\n    image: python:3-alpine\n    init: true\n    command: python -m http.server 80\n",
        },
      });
      const app = () =>
        den.state.apps?.find(({ id }) => id === "loft/loft-app");
      await until("the app", async () => app() !== undefined);
      await den.driver.changeApp("loft/loft-app", "start", steps());
      await until("it to run", async () => app()?.state === "running");
      await den.driver.changeApp("loft/loft-app", "stop", steps());

      await removePeriphery(beside);
      await removePeriphery(beside);
      expect(await containerId()).toBe("");
      await host.remove("loft");
      expect(await names()).not.toContain("loft");
      list.pop();
      den.driver.machinesChanged?.();
      await until("the app to go", async () => app() === undefined);
      expect(loft()).toBeUndefined();
      expect(aboutLoft()).toEqual([]);
      // Nobody loses the config of an app this way.
      const stack = await client.read("GetStack", { stack: "loft-app" });
      expect(stack.config?.server_id).toBe("");
      await client.write("DeleteStack", { id: "loft-app" });
    } finally {
      await den.stop();
      await rm(folder, { recursive: true, force: true });
    }
  }, 180_000);

  test("the program on a machine follows Komodo, and the old one comes back when it can't connect", async () => {
    const { client } = komodo;
    const { version } = await client.read("GetVersion", {});
    // There has to be an older one to start with.
    if (version === "2.3.4") return;
    const folder = await mkdtemp(join(tmpdir(), "dentest-"));
    const place: Place = {
      root: join(folder, "komodo"),
      container: "dentest-older",
      certificates: join(folder, "certificates"),
      patienceMs: 15_000,
      besideOthers: true,
    };
    const { public_key } = await client.read("GetCoreInfo", {});
    // Both this test and the container reach Core there.
    const address = (
      await $`docker inspect --format ${"{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}"} dentest-komodo-core-1`.text()
    ).trim();
    await client.write("CreateServer", {
      name: "cellar",
      config: { enabled: true },
      public_key: await peripheryKey(place),
    });
    const containerId = () =>
      $`docker ps -q --no-trunc --filter name=^dentest-older$`.text();
    /** Lets the next container into Komodo's network, which only this test needs. */
    const letIn = async (started: Promise<void>, before: string) => {
      await until(
        "its container",
        async () => !["", before].includes(await containerId()),
      );
      await $`docker network connect ${komodoNetwork} dentest-older`.quiet();
      await started;
    };
    const isOk = async () =>
      (await client.read("GetServerState", { server: "cellar" })).status ===
      "Ok";
    try {
      const old = {
        coreUrl: `http://${address}:9120`,
        version: "2.3.4",
        server: "cellar",
        corePublicKey: public_key.split(".")[0]!,
      };
      await letIn(startPeriphery(old, place), "");
      await until("the machine", isOk, 30);
      const compose = Buffer.from(
        "name: dentest-cellar\nservices:\n  web:\n    image: python:3-alpine\n    init: true\n    command: python -m http.server 80\n",
      );
      await $`docker compose -f - up -d < ${compose}`.quiet();
      const appStart = () =>
        $`docker inspect --format ${"{{.State.StartedAt}}"} dentest-cellar-web-1`.text();
      const before = await appStart();

      // Outside of the network, the new one can't connect. The old one was there before.
      const oldId = await containerId();
      await expect(updatePeriphery(() => {}, place)).rejects.toThrow(
        "The new version couldn't connect to Komodo, so the old one is back.",
      );
      expect(await containerId()).toBe(oldId);
      expect(await peripheryVersion(place)).toBe("2.3.4");
      await until("the old one again", isOk, 30);

      await letIn(
        updatePeriphery(() => {}, place),
        oldId,
      );
      expect(await peripheryVersion(place)).toBe(version);
      await until("the new one", isOk, 30);
      await $`docker restart --timeout 2 dentest-older`.quiet();
      await until("it after a restart", isOk, 30);
      expect(await appStart()).toBe(before);
    } finally {
      await removePeriphery(place);
      await client.write("DeleteServer", { id: "cellar" });
      await rm(folder, { recursive: true, force: true });
    }
  }, 180_000);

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
