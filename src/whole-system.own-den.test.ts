import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalState } from "./agent/local.ts";
import type { Job } from "./agent/protocol.ts";
import type { DenState, Operation } from "./core/types.ts";
import { homeApp } from "./features/home-den/files.ts";
import { fakePushService } from "./features/notifications/fake-push-service.ts";
import type {
  NotificationPage,
  PushDevice,
} from "./features/notifications/shared.ts";
import { token } from "./drivers/github/fake-github.ts";
import {
  type Files,
  machineId,
  versionOf,
  wholeSystem,
  type WholeSystem,
} from "./whole-system.ts";

// The den is an app of a machine that it looks after, and updates itself. With a real Docker, as root:
//
//   DOCKER_TEST=1 bun test src/whole-system.own-den.test.ts
//
// It needs sops. DOCKER_SOCKET names another socket. Everything made in Docker is called "snakeden" or
// "home-den", except for the network "proxy", so don't run it on a machine that has a den.
const isWanted = process.env.DOCKER_TEST === "1";
const socket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const app = "snakeden";
const appId = `${machineId}/${app}`;
const image = (version: string) => `ownden/snakeden:${version}`;

function docker(...command: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["docker", ...command], {
    env: { ...process.env, DOCKER_HOST: `unix://${socket}` },
  });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
}

function removeAll() {
  for (const project of [app, homeApp]) {
    const label = `label=com.docker.compose.project=${project}`;
    const all = ["--all", "--quiet", "--filter", label];
    const found = docker("container", "ls", ...all);
    if (found) docker("container", "rm", "--force", ...found.split("\n"));
  }
  const images = docker("images", "--quiet", image("0").split(":")[0]!);
  if (images) docker("image", "rm", "--force", ...new Set(images.split("\n")));
}

/** Each version, with what is wrong with it. */
const versions = {
  "1.0.0": "",
  "1.1.0": "",
  "1.2.0": "crashes",
  "1.3.0": "is silent",
  "1.4.0": "ruins the data",
  "1.5.0": "",
  "1.6.0": "",
  "1.7.0": "crashes",
  "1.8.0": "crashes at home",
};

async function buildImages(folder: string) {
  const { success, logs } = await Bun.build({
    entrypoints: [join(import.meta.dir, "test-den.ts")],
    ...{ target: "bun", outdir: folder, naming: "den.js" },
  });
  if (!success) throw new Error(logs.join("\n"));
  // The same as in the real image: the base, the user, the folder and the health check.
  const real = readFileSync(join(import.meta.dir, "../Dockerfile"), "utf8");
  const last = real.slice(real.lastIndexOf("\nFROM ") + 1);
  const kept = last
    .replaceAll(/^(COPY|LABEL|ENTRYPOINT) .*$/gm, "")
    .replace("USER bun", "COPY den.js ./\nUSER bun");
  for (const [version, mistake] of Object.entries(versions)) {
    writeFileSync(
      join(folder, "Dockerfile"),
      `${kept}\nENV MISTAKE="${mistake}"\nLABEL org.opencontainers.image.version=${version}\nENTRYPOINT ["bun", "den.js"]\n`,
    );
    docker("build", "--quiet", "--tag", image(version), folder);
  }
}

describe.skipIf(!isWanted)("a den that updates itself", () => {
  let system: WholeSystem;
  let folder: string;
  const pushes = fakePushService();
  const pushAt = pushes.subscribe("nobody").endpoint.replace(/nobody$/, "");
  let github = "";
  /** Another machine, with the home den. */
  let box: Bun.Subprocess | undefined;
  let homeAt = "";
  const files = (version: string): Files => ({
    [`${appId}/compose.yaml`]: `services:
  snakeden:
    image: ${image(version)}
    restart: unless-stopped
    read_only: true
    security_opt: ["no-new-privileges=true"]
    tmpfs:
      - /tmp
    # The pretended GitHub only listens on this computer.
    network_mode: host
    # That of the image, but nobody waits half a minute for each look.
    healthcheck: { interval: 2s }
    environment:
      TZ: \${TZ}
      PORT: "${new URL(system?.origin ?? "http://localhost:1").port}"
      DEN_URL: ${system?.origin ?? ""}
      DEN_PASSWORD: a long password
      DEN_SESSION_KEY: ${"k".repeat(32)}
      GITHUB_REPO: example/config
      GITHUB_TOKEN: ${token}
      GITHUB_MACHINES_TOKEN: ${token}_that_only_reads
      GITHUB_AT: ${github}
      PUSH_AT: ${pushAt}
      HOME_AT: ${homeAt}
    volumes:
      - \${APP_DATA}:/data
`,
  });

  /** What a browser sees that asks again until the den is there. */
  async function until<T>(
    look: (state: DenState) => T | undefined | false,
    what: string,
    ms = 90_000,
  ): Promise<T> {
    const end = Date.now() + ms;
    let last: unknown;
    while (Date.now() < end) {
      try {
        const found = look(await system.read());
        if (found) return found;
      } catch (error) {
        last = error;
      }
      await Bun.sleep(100);
    }
    const logs = [docker("ps", "--all"), system.agentLog(), keptLogs()].join(
      "\n",
    );
    throw new Error(`Not in time: ${what}. ${last}\n${logs}`);
  }
  const appIn = (state: DenState) => system.app(app)(state);

  /** As `snakeden update` on the machine itself, which needs no den. */
  async function deployLocally() {
    const unix = join(system.agentFolder, "run/agent.sock");
    const ask = (path: string, body?: unknown) =>
      fetch(`http://agent${path}`, {
        unix,
        ...(body !== undefined && {
          method: "POST",
          body: JSON.stringify(body),
        }),
      });
    const state = (await (await ask("/state")).json()) as LocalState;
    const { changes } = state.apps.apps.find(({ id }) => id === app)!;
    const { commit, id: seen } = changes!;
    const answer = await ask("/request", { kind: "deploy", app, commit, seen });
    const lines = (await answer.text()).trim().split("\n");
    return JSON.parse(lines.at(-1)!) as Job;
  }

  beforeAll(async () => {
    removeAll();
    folder = mkdtempSync(join(tmpdir(), "own-den-"));
    await buildImages(folder);
    system = await wholeSystem(
      { [`${machineId}/machine.toml`]: `system_access = ["${app}"]\n` },
      {
        environment: { REAL_DOCKER: socket, LIMIT_MS: "20000" },
        patienceMs: 60_000,
        isPushService: pushes.isPushService,
      },
    );
    github = system.github.api;
    const free = Bun.serve({ port: 0, fetch: () => new Response() });
    homeAt = `http://localhost:${free.port}`;
    await free.stop(true);
    await system.join();
    system.startAgent();
    await system.until(({ machines: [one] }) => one?.online, "the machine");
  }, 600_000);
  afterAll(async () => {
    box?.kill("SIGKILL");
    await system?.stop();
    pushes.stop();
    removeAll();
    rmSync(folder, { recursive: true, force: true });
  });

  /** What containers have said that are gone. */
  function keptLogs(): string {
    const place = join(system.agentFolder, "logs", app);
    const names = existsSync(place) ? readdirSync(place) : [];
    const texts = names.map((one) => readFileSync(join(place, one), "utf8"));
    return texts.join("").slice(-3000);
  }

  let history: Operation[];

  test("begins as an app that has the data of a den", async () => {
    await system.post("/api/profile", { name: "Sam" });
    const subscription = pushes.subscribe("phone");
    const added = await system.post("/api/notifications/devices", {
      subscription,
    });
    expect(added.status).toBe(200);
    await system.github.push("main", {
      ...files("1.0.0"),
      [`${appId}/app.toml`]: 'updates = "ask"\nowner = "1000:1000"\n',
    });
    await system.post("/api/config/check", { id: `agent:${machineId}` });
    await system.until(appIn, "the app in Git");

    // The first den is only a process of this test. The container goes on with its data.
    await system.stopDen();
    const data = join(system.agentFolder, "apps", app);
    mkdirSync(data, { recursive: true });
    cpSync(join(system.folder, "den"), data, { recursive: true });
    for (const name of ["", ...readdirSync(data, { recursive: true })]) {
      chownSync(join(data, String(name)), 1000, 1000);
    }
    const deployed = await deployLocally();
    if (deployed.status !== "succeeded") {
      throw new Error(`${deployed.problem}\n${keptLogs()}`);
    }
    const own = await until((state) => {
      const one = appIn(state);
      return one?.state === "running" && one;
    }, "the den in its container");
    expect(versionOf(own)).toBe("1.0.0");
    // Nobody can stop it from its own page.
    expect(own.actions).not.toContain("stop");
  }, 180_000);

  let number = 0;
  /** What somebody does who sees a new version and presses the button. */
  async function pressUpdate(version: string): Promise<string> {
    await system.github.propose(++number, { files: files(version) });
    const { id, commit } = await until(
      (state) =>
        appIn(state)?.updates?.find(
          ({ changes, problem }) =>
            !problem && changes.some(({ to }) => to === version),
        ),
      `the proposal of ${version}`,
    );
    const answer = await system.post("/api/apps/action", {
      ...{ id: appId, action: "update", update: { id, commit } },
    });
    const operation = (await answer.json()) as Operation;
    expect(answer.status).toBe(200);
    return operation.id;
  }
  const endOf = (id: string) =>
    until(
      ({ operations }) =>
        operations.find((one) => one.id === id && one.status !== "running"),
      "the end of the update",
    );
  const devices = () => system.get<PushDevice[]>("/api/notifications/devices");
  const inGit = async () => await system.github.file(`${appId}/compose.yaml`);
  const older = async () =>
    (await system.get<{ operations: Operation[] }>("/api/operations"))
      .operations;

  test("presses the button, and the new den says that it has worked", async () => {
    const container = docker("ps", "--quiet", "--filter", `name=${app}-`);
    const id = await pressUpdate("1.1.0");
    const done = await endOf(id);
    expect(done).toMatchObject({ status: "succeeded" });
    expect(done.automatic).toBeFalsy();
    expect(docker("ps", "--quiet", "--filter", `name=${app}-`)).not.toBe(
      container,
    );
    const state = await until(
      (state) => versionOf(appIn(state)) === "1.1.0" && state,
      "the new version",
    );
    expect(appIn(state)!.updates ?? []).toEqual([]);
    // The session is the one from before, and so is all that the den knows.
    expect(state.profile).toEqual({ name: "Sam" });
    expect(await devices()).toMatchObject([{ push: true }]);
    history = await older();
    expect(history.filter((one) => one.id === id)).toHaveLength(1);
    expect(await inGit()).toBe(files("1.1.0")[`${appId}/compose.yaml`]!);
  }, 180_000);

  for (const [version, mistake] of Object.entries(versions).slice(2, 5)) {
    test(`comes back with its data when the new version ${mistake}`, async () => {
      const before = pushes.deliveries.length;
      const known = (await older()).map(({ id }) => id);
      const id = await pressUpdate(version);
      const failed = await endOf(id);
      expect(failed.status).toBe("failed");
      expect(failed.problem).toMatch(
        /The version before runs again, with its data from before\. Git has the version before again too\.$/,
      );
      const state = await until((state) => {
        const one = appIn(state);
        return one?.state === "running" && !one.otherChanges && state;
      }, "the version before");
      expect(versionOf(appIn(state))).toBe("1.1.0");
      expect(state.profile).toEqual({ name: "Sam" });
      expect(await devices()).toMatchObject([{ push: true }]);
      expect((await older()).map((one) => one.id)).toEqual([id, ...known]);
      expect(await inGit()).toBe(files("1.1.0")[`${appId}/compose.yaml`]!);

      // One message says it. The phone only hears of it when the person may have looked away by then.
      const tookMs =
        Date.parse(failed.finishedAt!) - Date.parse(failed.startedAt);
      const wanted = tookMs < 30_000 ? 0 : 1;
      const own = async () =>
        (
          await system.get<NotificationPage>("/api/notifications")
        ).notifications.filter(({ at }) => at >= failed.startedAt);
      const end = performance.now() + 30_000;
      const isTold = async () =>
        (await own()).length > 0 && pushes.deliveries.length - before >= wanted;
      while (!(await isTold()) && performance.now() < end) {
        await Bun.sleep(200);
      }
      // The den looks every five seconds whether there is something to say, so a second one would be here.
      await Bun.sleep(6000);
      expect(await own()).toMatchObject([
        {
          title: `Couldn't update Snakeden to ${version}`,
          text: failed.problem,
        },
      ]);
      expect(pushes.deliveries.slice(before)).toHaveLength(wanted);
    }, 240_000);
  }

  test("takes the next version that works", async () => {
    const id = await pressUpdate("1.5.0");
    expect(await endOf(id)).toMatchObject({ status: "succeeded" });
    expect((await older()).map((one) => one.id)).toContain(history[0]!.id);
  }, 180_000);

  const boxId = "home-box";
  const homeId = `${boxId}/${homeApp}`;
  const homeIn = ({ apps }: DenState) => apps.find(({ id }) => id === homeId);
  const homeContainer = () =>
    docker("ps", "--quiet", "--filter", `name=${homeApp}-`);

  test("gives a home den the version that it runs itself", async () => {
    const place = join(folder, "box");
    const environment = {
      ...{ ...process.env, REAL_DOCKER: socket, LIMIT_MS: "20000" },
      // On the same computer, so it has to say that it's another one.
      BOOT_ID: "aaaaaaaa-0000-4000-8000-000000000002",
    };
    const run = (...command: string[]) =>
      Bun.spawn(
        [
          ...[process.execPath, join(import.meta.dir, "agent/test-service.ts")],
          ...[place, system.repoFolder(), ...command],
        ],
        {
          env: environment,
          ...{ stdout: Bun.file(`${place}.log`), stderr: "inherit" },
        },
      );
    const invited = await system.post("/api/machines/invite", {
      name: "Home box",
    });
    const { command } = (await invited.json()) as { command: string };
    expect(await run("join", ...command.split(" ").slice(-2)).exited).toBe(0);
    box = run();
    const { publicKey } = await until(
      ({ machines }) => machines.find(({ id }) => id === boxId)?.missingKey,
      "the key of the other machine",
    );
    await system.post("/api/machines/save-key", { id: boxId, publicKey });
    await until(
      ({ machines }) =>
        machines.some(({ id, missingKey }) => id === boxId && !missingKey),
      "the key in Git",
    );

    // What the den writes itself needs Traefik and two names. With files that are there already, it only
    // adds the key and the version.
    await system.github.push("main", {
      [`${homeId}/compose.yaml`]: `services:
  home-den:
    image: ${image("1.0.0")}
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp
    network_mode: host
    healthcheck: { interval: 2s }
    environment:
      TZ: \${TZ}
      PORT: "${new URL(homeAt).port}"
      DEN_URL: ${homeAt}
      MAIN_DEN_URL: ${system.origin}
      HOME_DEN_KEY: \${HOME_DEN_KEY}
      PUSH_AT: ${pushAt}
      BOOT_ID: ${environment.BOOT_ID}
    volumes:
      - \${APP_DATA}:/data
`,
      [`${homeId}/traefik.yaml`]: "http: {}\n",
      [`${homeId}/app.toml`]: 'updates = "ask"\nowner = "1000:1000"\n',
    });
    const answer = await system.post("/api/home-den/add", { machine: boxId });
    const added = (await answer.json()) as Operation & { problem?: string };
    expect(added.problem).toBeUndefined();
    expect(await endOf(added.id)).toMatchObject({ status: "succeeded" });
    expect(versionOf(homeIn(await system.read()))).toBe("1.5.0");
  }, 180_000);

  const homeIsThere = ({ dens }: DenState) =>
    dens.role === "main" && dens.home?.connected === true;

  test("updates the home den after itself", async () => {
    const id = await pressUpdate("1.6.0");
    expect(await endOf(id)).toMatchObject({ status: "succeeded" });
    await until(
      (state) =>
        versionOf(homeIn(state)) === "1.6.0" &&
        homeIn(state)?.state === "running" &&
        homeIsThere(state),
      "the home den with the new version",
    );
    // The new version runs before the change is over, because the machine then waits whether it stays well.
    const follows = await until(({ operations }) => {
      // The newest comes first.
      const last = operations.find(({ target }) => target.id === homeId);
      return last?.status !== "running" && last;
    }, "the end of its update");
    expect(follows).toMatchObject({ status: "succeeded", automatic: true });
  }, 180_000);

  test("keeps a version away from the home den that doesn't work", async () => {
    const container = homeContainer();
    const id = await pressUpdate("1.7.0");
    expect(await endOf(id)).toMatchObject({ status: "failed" });
    await until(homeIsThere, "the home den");
    // It has worked for long enough again to give away what it runs.
    await Bun.sleep(5000);
    expect(homeContainer()).toBe(container);
    expect(await system.github.file(`${homeId}/compose.yaml`)).toContain(
      image("1.6.0"),
    );
  }, 180_000);

  test("the home den comes back too when it fails alone", async () => {
    const id = await pressUpdate("1.8.0");
    expect(await endOf(id)).toMatchObject({ status: "succeeded" });
    const failed = await until(
      ({ operations }) =>
        operations.find(
          ({ target, status }) => target.id === homeId && status === "failed",
        ),
      "the end of its update",
    );
    expect(failed.problem).toContain("The version before runs again");
    const state = await until(
      (state) =>
        homeIsThere(state) && homeIn(state)?.state === "running" && state,
      "the home den from before",
    );
    expect(versionOf(homeIn(state))).toBe("1.6.0");
    expect(versionOf(appIn(state))).toBe("1.8.0");
    const { ok } = await fetch(`${homeAt}/api/health`);
    expect(ok).toBeTrue();
  }, 180_000);
});
