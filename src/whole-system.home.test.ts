// Two dens and three machines. The home den runs as an app on one of them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "./command/index.ts";
import { Logins } from "./command/logins.ts";
import { newKey } from "./core/key-text.ts";
import { homeApp } from "./features/home-den/files.ts";
import { machines, type TwoDens, twoDens } from "./two-dens.ts";

const compose = (image: string) => `services:
  web:
    image: ${image}
    restart: unless-stopped
`;
const homeId = `home/${homeApp}`;

/** The number of messages once an outage from an earlier test is over and everybody has heard so. */
async function calm({ deliveries }: TwoDens["pushes"]): Promise<number> {
  for (;;) {
    const count = deliveries.length;
    await Bun.sleep(1000);
    const isOpen = deliveries.at(-1)?.message.title.endsWith(" is down");
    if (deliveries.length === count && !isOpen) return count;
  }
}

// The home den gets its data as a user of its own, which only root can arrange, and a key that SOPS encrypts.
const canRun = process.getuid?.() === 0 && Bun.which("sops") !== null;
describe.skipIf(!canRun)("a main den and a home den", () => {
  let world: TwoDens;
  beforeAll(async () => {
    world = await twoDens({
      ...Object.fromEntries(
        machines.map((name) => [`${name}/machine.toml`, ""]),
      ),
      "vps/snakeden/compose.yaml": compose("ghcr.io/example/snakeden:1.0.0"),
      "home/wiki/compose.yaml": compose("wiki:1.0.0"),
      "garage/photos/compose.yaml": compose("photos:1.0.0"),
    });
    for (const name of machines) await world.join(name);
    for (const name of machines) await world.main.installAll(name);
  }, 60_000);
  afterAll(() => world?.stop());

  test("is added with one action, and the machines at home trust it", async () => {
    const { main, home } = world;
    const wrong = await main.post("/api/home-den/add", { machine: "vps" });
    expect(((await wrong.json()) as { problem: string }).problem).toContain(
      "The main den runs on vps",
    );
    const phone = world.pushes.subscribe("phone");
    await main.post("/api/notifications/devices", { subscription: phone });

    const done = await main.change("/api/home-den/add", { machine: "home" });
    expect(done).toMatchObject({ title: "Add home den", status: "succeeded" });
    expect(world.imageOf("home", homeApp)).toBe(
      "ghcr.io/example/snakeden:1.0.0",
    );
    // Nothing in Git opens it.
    const secrets = await world.github.file(`${homeId}/secrets.env`);
    expect(secrets).toContain("HOME_DEN_KEY=ENC[");

    // The same login is good for both.
    expect(await home.logIn("a wrong password")).toBe(401);
    expect(await home.logIn()).toBe(200);
    const state = await home.until(
      (state) => state.apps.length === 3 && state,
      "the apps at home",
    );
    expect(state.machines.map(({ id }) => id).sort()).toEqual([
      ...["garage", "home"],
    ]);
    expect(state.dens).toMatchObject({ role: "home", main: { answers: true } });
    const { dens } = (await main.read())!;
    expect(dens).toMatchObject({
      home: { connected: true, machines: ["home", "garage"] },
    });
  }, 60_000);

  test("one cookie opens both, and only from the time when there are two", async () => {
    const { main, home } = world;
    const answer = await main.post("/api/login", {
      password: "a long password",
    });
    const [cookie] = answer.headers.getSetCookie();
    expect(cookie).toContain("Domain=localhost");
    const visitor = world.browser("home");
    visitor.useCookie(cookie!.split(";")[0]!);
    expect((await visitor.read())?.dens.role).toBe("home");
    expect(await home.post("/api/profile", { name: "x" })).toHaveProperty(
      "status",
      409,
    );
  });

  test("each den sees what the other one does", async () => {
    const { main, home } = world;
    const goOn = world.holdDocker("garage");
    const id = await home.begin("/api/apps/action", {
      ...{ id: "garage/photos", action: "restart" },
    });
    const seen = await main.until(
      ({ operations }) =>
        operations.find(({ status, from }) => status === "running" && from),
      "the change of the home den",
    );
    expect(seen).toMatchObject({
      ...{ title: "Restart Photos", from: "the home den" },
      target: { kind: "app", id: "garage/photos" },
    });
    // Only one of them changes an app at a time.
    const refused = await main.post("/api/apps/action", {
      ...{ id: "garage/photos", action: "stop" },
    });
    expect(refused.status).toBe(409);
    goOn();
    expect((await home.endOf(id)).status).toBe("succeeded");
    expect((await main.endOf(seen.id)).status).toBe("succeeded");
  }, 30_000);

  test("when both ask at the same moment, the machine does one after the other", async () => {
    const { main, home } = world;
    const body = { id: "home/wiki", action: "restart" };
    const all = await Promise.allSettled(
      [main, home].map((den) => den.change("/api/apps/action", body)),
    );
    const ends = all.map((one) =>
      one.status === "fulfilled" ? one.value.status : "refused",
    );
    expect(ends).toContain("succeeded");
    for (const den of [main, home]) {
      await den.until(
        ({ apps }) =>
          apps.some(
            ({ id, state, isBusy }) =>
              id === "home/wiki" && state === "running" && !isBusy,
          ),
        "the app that runs",
      );
    }
  }, 30_000);

  test("without the main den, the home den goes on and says so once", async () => {
    const { main, home, pushes } = world;
    const before = await calm(pushes);
    await world.stopMain();
    await home.until(
      ({ dens }) => dens.role === "home" && !dens.main.answers,
      "the main den that is gone",
    );
    const done = await home.change("/api/apps/action", {
      ...{ id: "garage/photos", action: "stop" },
    });
    expect(done.status).toBe("succeeded");
    while (pushes.deliveries.length === before) await Bun.sleep(20);
    await Bun.sleep(1500);
    expect(
      pushes.deliveries.slice(before).map(({ message }) => message),
    ).toMatchObject([
      { title: "vps is down", level: "critical", open: "/", tag: "dens" },
    ]);

    world.startMain();
    while (pushes.deliveries.length < before + 2) await Bun.sleep(20);
    const { message } = pushes.deliveries.at(-1)!;
    expect(message).toMatchObject({ title: "vps is back", tag: "dens" });
    // The main den finds out from the machine what it has missed.
    const missed = await main.until(
      ({ operations }) =>
        operations.find(({ title }) => title === "Stop Photos"),
      "the change that it has missed",
    );
    expect(missed).toMatchObject({
      ...{ status: "succeeded", from: "the home den" },
    });
    const start = { id: "garage/photos", action: "start" };
    await main.until(
      ({ apps }) =>
        apps.some(({ id, state }) => id === start.id && state === "stopped"),
      "the machine",
    );
    expect((await main.change("/api/apps/action", start)).status).toBe(
      "succeeded",
    );
  }, 60_000);

  test("the command line finds the home den when the main den is away", async () => {
    const { main, homeUrl } = world;
    const logins = new Logins(join(world.folder, "laptop", "logins.json"));
    const run = async (...args: string[]) => {
      const said = { out: "", error: "" };
      const terminal = {
        out: (text: string) => void (said.out += `${text}\n`),
        error: (text: string) => void (said.error += `${text}\n`),
        ask: async () => undefined,
      };
      const code = await runCommand(args, terminal, logins);
      return { code, ...said };
    };
    const key = newKey();
    const asked = await fetch(`${main.at}/api/keys/ask`, {
      method: "POST",
      headers: { origin: main.origin, authorization: `Bearer ${key}` },
      body: JSON.stringify({ name: "Laptop" }),
    });
    const { code } = (await asked.json()) as { code: string };
    await main.post("/api/keys/allow", { code, rights: "change" });
    logins.add({ address: world.mainUrl, key });
    expect((await run("apps")).code).toBe(0);
    expect(logins.list()[0]!.home).toBe(homeUrl);

    // The home den has the key a moment later.
    await Bun.sleep(300);
    await world.stopMain();
    const { error, ...rest } = await run("restart", "wiki");
    expect(rest).toEqual({ code: 0, out: "Wiki restarted.\n" });
    expect(error).toStartWith(
      `${world.mainUrl} doesn't answer. This is the home den, ${homeUrl}.`,
    );
    world.startMain();
    await main.until(
      ({ dens }) => dens.role === "main" && dens.home?.connected,
      "the home den",
    );
  }, 30_000);

  test("without internet at home, the home den works and doesn't blame the main den", async () => {
    const { main, home, line, pushes } = world;
    const before = await calm(pushes);
    world.setOutside(false);
    line.close();
    await main.until(
      ({ dens, machines }) =>
        dens.role === "main" &&
        dens.home?.connected === false &&
        machines
          .filter(({ id }) => id !== "vps")
          .every(({ online }) => online === false),
      "the outage",
    );
    // The machine with the main den is on the other side.
    expect(
      (await main.read())!.machines.find(({ id }) => id === "vps")?.online,
    ).toBe(true);
    const done = await home.change("/api/apps/action", {
      ...{ id: "home/wiki", action: "restart" },
    });
    expect(done.status).toBe("succeeded");
    await Bun.sleep(1200);
    expect(pushes.deliveries).toHaveLength(before);
    line.open();
    world.setOutside(true);
    await main.until(
      ({ dens, machines }) =>
        dens.role === "main" &&
        dens.home?.connected &&
        machines.every(({ online }) => online),
      "the end of the outage",
    );
  }, 60_000);

  test("when only the line between them is gone, a device shows one message", async () => {
    const { main, home, line, pushes } = world;
    const before = await calm(pushes);
    line.close();
    while (pushes.deliveries.length === before) await Bun.sleep(20);
    // The main den uses the same tag for "Home is offline", so the last one takes the place of the others.
    expect(pushes.deliveries.at(-1)!.message.tag).toBe("dens");
    const both = await Promise.all([
      main.change("/api/apps/action", {
        ...{ id: "vps/snakeden", action: "restart" },
      }),
      home.change("/api/apps/action", { id: "home/wiki", action: "restart" }),
    ]);
    for (const { status } of both) expect(status).toBe("succeeded");
    line.open();
    while (pushes.deliveries.at(-1)!.message.title !== "vps is back") {
      await Bun.sleep(20);
    }
    expect(pushes.deliveries).toHaveLength(before + 2);
  }, 60_000);

  test("what has changed while the home den was off arrives when it's back", async () => {
    const { main, home, pushes } = world;
    const goOn = await world.pauseHome();
    const tablet = pushes.subscribe("tablet");
    await main.post("/api/notifications/devices", { subscription: tablet });
    await world.stopMain();
    world.setLogin({ password: "another long password" });
    world.startMain();
    expect(await main.logIn()).toBe(200);
    goOn();
    await main.until(
      ({ dens }) => dens.role === "main" && dens.home?.connected,
      "the home den",
    );
    // Nobody gets in with the login from before.
    const old = home.cookie();
    expect(await home.logIn("a long password")).toBe(401);
    home.useCookie(old);
    expect(await home.read()).toBeUndefined();
    expect(await home.logIn()).toBe(200);
    const devices = await fetch(`${home.at}/api/notifications/devices`, {
      headers: { cookie: home.cookie() },
    });
    expect(await devices.json()).toHaveLength(2);
  }, 60_000);

  test("the home den gets the version of the main den, after that", async () => {
    const { main, github } = world;
    await github.push("main", {
      "vps/snakeden/compose.yaml": compose("ghcr.io/example/snakeden:1.1.0"),
    });
    await main.installAll("vps");
    const done = await main.until(
      ({ operations }) =>
        operations.find(
          ({ automatic, status, target }) =>
            automatic && status !== "running" && target.id === homeId,
        ),
      "the update of the home den",
    );
    expect(done).toMatchObject({ status: "succeeded" });
    expect(world.imageOf("home", homeApp)).toBe(
      "ghcr.io/example/snakeden:1.1.0",
    );
    expect(await github.file(`${homeId}/compose.yaml`)).toContain(
      "image: ghcr.io/example/snakeden:1.1.0\n",
    );
  }, 60_000);

  test("a machine can be left out, and isn't trusted then", async () => {
    const { main, home } = world;
    const trusts = () =>
      JSON.parse(
        readFileSync(join(world.folderOf("garage"), "state.json"), "utf8"),
      ).home !== undefined;
    expect(trusts()).toBe(true);
    await main.post("/api/home-den/machines", { id: "garage", use: false });
    await home.until(({ machines }) => machines.length === 1, "one machine");
    while (trusts()) await Bun.sleep(20);
    await main.post("/api/home-den/machines", { id: "garage", use: true });
    await home.until(
      ({ machines }) =>
        machines.length === 2 && machines.every(({ online }) => online),
      "both machines",
    );
  }, 30_000);

  test("a home den that the main den doesn't know anymore closes, and blames nobody", async () => {
    const { main, home, pushes } = world;
    const before = await calm(pushes);
    const file = join(world.folder, "home-den", "shared.json");
    expect(existsSync(file)).toBe(true);
    // Its container is still there, as on a machine that can't be reached.
    const goOn = world.holdDocker("home", "down-waits");
    const id = await main.begin("/api/home-den/remove");
    while (existsSync(file)) await Bun.sleep(20);
    expect(await home.read()).toBeUndefined();
    expect(await home.logIn()).not.toBe(200);
    await Bun.sleep(1200);
    expect(pushes.deliveries).toHaveLength(before);
    goOn();
    expect((await main.endOf(id)).status).toBe("succeeded");
    // It can come back, with a new key.
    const again = await main.change("/api/home-den/add", { machine: "home" });
    expect(again).toMatchObject({ status: "succeeded" });
    expect(await home.logIn()).toBe(200);
  }, 60_000);

  test("without it, nothing is left of the trust", async () => {
    const { main, github } = world;
    const done = await main.change("/api/home-den/remove");
    expect(done).toMatchObject({ status: "succeeded" });
    expect((await main.read())!.dens).not.toHaveProperty("home");
    expect(world.imageOf("home", homeApp)).toBeUndefined();
    await expect(github.file(`${homeId}/compose.yaml`)).rejects.toThrow();
    for (const name of ["home", "garage"] as const) {
      const state = readFileSync(
        join(world.folderOf(name), "state.json"),
        "utf8",
      );
      expect(JSON.parse(state)).not.toHaveProperty("home");
    }
    expect(existsSync(join(world.folderOf("home"), "apps", homeApp))).toBe(
      false,
    );
  }, 60_000);
});
