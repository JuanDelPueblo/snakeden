// Two dens and three machines. The home den runs as an app on one of them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "./command/index.ts";
import { Logins } from "./command/logins.ts";
import { newKey } from "./core/key-text.ts";
import { TestAuthenticator } from "./core/test-authenticator.ts";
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

    // Nobody could open it behind a Traefik from before.
    const traefik = "home/traefik/compose.yaml";
    await world.github.push("main", { [traefik]: compose("traefik:v3.8.3") });
    expect(
      await main.change("/api/home-den/add", { machine: "home" }),
    ).toMatchObject({
      status: "failed",
      problem: expect.stringContaining(`Add that to ${traefik}`),
    });
    // Without a Traefik that is SnakeDen's, somebody has another way in.
    await world.github.push("main", { [traefik]: compose("door:1.0.0") });

    const add = () => main.change("/api/home-den/add", { machine: "home" });
    // One that never comes up can be added again, and goes on where it stopped.
    const goOn = await world.pauseHome();
    expect(await add()).toMatchObject({ status: "failed" });
    expect((await main.read())!.dens).toMatchObject({
      home: { connected: false, addAgain: "unanswered" },
    });
    goOn();
    // Two at once would each write themselves down as the one.
    const [done, other] = await Promise.all([
      add(),
      main.post("/api/home-den/add", { machine: "garage" }),
    ]);
    expect(other.status).toBe(409);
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
      (state) => state.apps.length === 4 && state,
      "the apps at home",
    );
    expect(state.machines.map(({ id }) => id).sort()).toEqual([
      ...["garage", "home"],
    ]);
    expect(state.dens).toMatchObject({ role: "home", main: { answers: true } });
    const { dens } = (await main.read())!;
    expect(dens).not.toHaveProperty("home.addAgain");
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

  test("Home uses the shared layout after the main den restarts and resets from there", async () => {
    const { main, home } = world;
    const sections = [{ name: "Favorites", tiles: ["1".repeat(32)] }];
    const path = "/api/profile/home";
    expect((await main.post(path, { revision: 0, sections })).status).toBe(200);
    await home.until(
      ({ profile }) => profile.home?.revision === 1,
      "the saved layout",
    );
    expect((await home.read())?.profile.home?.sections).toEqual(sections);
    expect(
      (await home.post(path, { revision: 1, sections: null })).status,
    ).toBe(409);
    await world.stopMain();
    try {
      await home.until(
        ({ dens }) => dens.role === "home" && !dens.main.answers,
        "the offline main den",
      );
      expect((await home.read())?.profile.home).toEqual({
        revision: 1,
        sections,
      });
    } finally {
      world.startMain();
    }
    await main.until(
      ({ profile }) => profile.home?.revision === 1,
      "the layout on disk",
    );
    expect(
      (await main.post(path, { revision: 1, sections: null })).status,
    ).toBe(200);
    await home.until(
      ({ profile }) => profile.home?.revision === 2,
      "the reset layout",
    );
    expect((await home.read())?.profile.home?.sections).toBeNull();
  }, 60_000);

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

  test("a restart of the main den in between is no failure, and changes no history", async () => {
    const { main, home, pushes } = world;
    const before = await calm(pushes);
    const goOn = world.holdDocker("garage");
    const id = await home.begin("/api/apps/action", {
      ...{ id: "garage/photos", action: "restart" },
    });
    const find = () =>
      main.until(
        ({ operations }) =>
          operations.find(({ status, from }) => status === "running" && from),
        "the change of the home den",
      );
    const seen = await find();
    await world.stopMain();
    world.startMain();
    expect((await find()).id).toBe(seen.id);
    goOn();
    expect((await home.endOf(id)).status).toBe("succeeded");
    expect((await main.endOf(seen.id)).status).toBe("succeeded");
    const { operations } = (await main.read())!;
    expect(operations.filter((one) => one.id === seen.id)).toHaveLength(1);
    expect(operations.some(({ status }) => status === "interrupted")).toBe(
      false,
    );
    await calm(pushes);
    const titles = pushes.deliveries.slice(before).map((one) => one.message);
    expect(titles.filter(({ tag }) => tag !== "dens")).toEqual([]);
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
      `${world.mainUrl} doesn't answer. The home den ${homeUrl} answers in its place.`,
    );
    world.startMain();
    await main.until(
      ({ dens }) => dens.role === "main" && dens.home?.connected,
      "the home den",
    );
  }, 30_000);

  test("a passkey of the main den opens the home den, and only the main den changes it", async () => {
    const { main, home } = world;
    const inText = (answer: Record<string, string | Buffer>) =>
      Object.fromEntries(
        Object.entries(answer).map(([name, value]) => [
          name,
          typeof value === "string" ? value : value.toString("base64url"),
        ]),
      );
    const ask = async (den: typeof main, path: string, body = {}) =>
      Object(await (await den.post(path, body)).json());
    const place = { origin: main.origin, rpId: "localhost" };
    const device = new TestAuthenticator("ES256", place);
    const password = "a long password";
    const { challenge } = await ask(main, "/api/passkeys/begin", {
      password,
      name: "Phone",
    });
    const { id } = await ask(main, "/api/passkeys/add", {
      ...{ name: "Phone", ...inText(device.make(challenge)) },
    });
    const beginAtHome = async () =>
      (await ask(home, "/api/login/passkey/begin")).request;
    while (!(await beginAtHome())) await Bun.sleep(20);

    const logIn = async (origin: string) => {
      const { challenge } = await beginAtHome();
      const answer = inText(device.use(challenge, { origin }));
      return await home.post("/api/login/passkey", answer);
    };
    const login = await logIn(home.origin);
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("snakeden_shared=");
    expect((await logIn(main.origin)).status).toBe(401);

    // Without the cookie of the password, only that of the passkey is left.
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const isIn = async ({ at }: typeof main) =>
      (
        (await (
          await fetch(`${at}/api/session`, { headers: { cookie } })
        ).json()) as { loggedIn: boolean }
      ).loggedIn;
    expect([await isIn(main), await isIn(home)]).toEqual([true, true]);
    const stream = await fetch(`${home.at}/api/events`, {
      headers: { cookie },
    });

    const refused = await home.post("/api/passkeys/remove", { id });
    expect(refused.status).toBe(409);
    await main.post("/api/passkeys/remove", { id });
    expect(await isIn(main)).toBeFalse();
    // The home den hears of it a moment later, and ends what is open.
    for await (const _ of stream.body!);
    expect(await isIn(home)).toBeFalse();
    expect(await beginAtHome()).toBeUndefined();
  }, 20_000);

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
    // Everything else answers a moment before the line to the main den is open again.
    await Bun.sleep(1200);
    expect(pushes.deliveries).toHaveLength(before);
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
    goOn();
    await main.until(
      ({ dens }) => dens.role === "main" && dens.home?.connected,
      "the home den",
    );
    await Bun.sleep(300);
    const devices = await fetch(`${home.at}/api/notifications/devices`, {
      headers: { cookie: home.cookie() },
    });
    expect(await devices.json()).toHaveLength(2);
  }, 60_000);

  test("a new password closes the home den until it's added again", async () => {
    const { main, home, pushes } = world;
    const before = await calm(pushes);
    const page = await home.watch();
    const token = world.homeToken();
    const oldKey = await notificationKey();
    await Bun.sleep(100);
    expect(page.isOver()).toBe(false);
    await world.stopMain();
    world.setLogin({ password: "another long password" });
    world.startMain();
    expect(await main.logIn()).toBe(200);
    // Somebody may have changed it because this key was stolen.
    expect(await askWith(token)).toBe(401);
    // Nor may whoever has it send notifications in the name of this den.
    const renewed = await notificationKey();
    expect(renewed).not.toBe(oldKey);
    while (!page.isOver()) await Bun.sleep(20);
    while (machines.some(world.trustsHome)) await Bun.sleep(20);
    expect(await home.read()).toBeUndefined();
    expect(await home.logIn()).toBe(503);
    await main.until(
      ({ dens }) =>
        dens.role === "main" && dens.home?.addAgain === "login-changed",
      "the home den that has to be added again",
    );
    const isTold = () =>
      pushes.deliveries
        .slice(before)
        .some(({ message }) => message.title.startsWith("The home den has to"));
    while (!isTold()) await Bun.sleep(20);
    // Once is enough. After every change, each device has to subscribe again.
    expect(await notificationKey()).toBe(renewed);

    const again = await main.change("/api/home-den/add", { machine: "home" });
    expect(again).toMatchObject({ status: "succeeded" });
    expect(await home.logIn("a long password")).toBe(401);
    expect(await home.logIn()).toBe(200);
    expect(await askWith(token)).toBe(401);
  }, 60_000);

  test("the home den gets the version of the main den, also when it can't connect", async () => {
    const { main, github } = world;
    const goOn = await world.pauseHome();
    await main.until(
      ({ dens }) => dens.role === "main" && !dens.home?.connected,
      "the home den that is gone",
    );
    // This one is from the time when it was with all apps, and when every container got to Tailscale.
    const now = await github.file(`${homeId}/compose.yaml`);
    const inOwn = "networks: { default: { gw_priority: 1 }, den: {} }";
    const old = now
      .replace(inOwn, "networks: [proxy]")
      .replace("\n  den:\n", "\n  proxy:\n");
    expect(old).not.toMatch(/ den: *(\{|$)/m);
    await github.push("main", {
      "vps/snakeden/compose.yaml": compose("ghcr.io/example/snakeden:1.1.0"),
      [`${homeId}/compose.yaml`]: old,
      [`${homeId}/app.toml`]: 'updates = "ask"\nowner = "1000:1000"\n',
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
    expect(await github.file(`${homeId}/compose.yaml`)).toBe(
      now.replace("snakeden:1.0.0", "snakeden:1.1.0"),
    );
    expect(await github.file(`${homeId}/app.toml`)).toContain(
      "tailscale = true\n",
    );
    goOn();
    await main.until(
      ({ dens }) => dens.role === "main" && dens.home?.connected,
      "the home den",
    );
  }, 60_000);

  test("the home den updates an app from Git while the main den is away", async () => {
    const { main, home, github } = world;
    const file = "home/wiki/compose.yaml";
    expect(await github.file(file)).toBe(compose("wiki:1.0.0"));
    // The machine has seen the changed version in Git before the main den goes away.
    await github.push("main", { [file]: compose("wiki:1.1.0") });
    expect(
      (await main.post("/api/config/check", { id: "agent:home" })).status,
    ).toBe(204);
    const pending = await home.until(({ apps }) => {
      const app = apps.find(({ id }) => id === "home/wiki");
      return app?.updateAvailable && app.actions.includes("update") && app;
    }, "the changed version in Git at home");
    expect(pending.services).toMatchObject([{ image: "wiki:1.0.0" }]);

    await world.stopMain();
    await home.until(
      ({ dens }) => dens.role === "home" && !dens.main.answers,
      "the main den that is gone",
    );
    const commits = await github.log();

    // New apps are only installed by the main den.
    const wanted = {
      machine: "home",
      name: "Notes",
      address: "notes.example.com",
      compose: compose("notes:1.0.0"),
      answers: {},
      updatesItself: false,
      access: "everyone",
    };
    const refusedPlan = await home.post("/api/install/plan", wanted);
    const refusedStart = await home.post("/api/install/start", {
      ...wanted,
      plan: "made up",
    });
    for (const refused of [refusedPlan, refusedStart]) {
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({
        problem: `The home den can't do that. Use the main den at ${world.mainUrl}.`,
      });
    }
    expect(
      (await home.read())!.apps.find(({ id }) => id === "home/notes"),
    ).toBeUndefined();
    expect(await github.log()).toEqual(commits);

    const done = await home.change("/api/apps/action", {
      id: "home/wiki",
      action: "update",
    });
    expect(done).toMatchObject({
      ...{ title: "Update Wiki", action: "update", status: "succeeded" },
      target: { kind: "app", id: "home/wiki", name: "Wiki" },
    });
    await home.until(
      ({ apps }) =>
        apps.some(
          ({ id, services }) =>
            id === "home/wiki" &&
            services.some(({ image }) => image === "wiki:1.1.0"),
        ),
      "the new version of Wiki at home",
    );
    // It used what the machine had seen, and wrote nothing to Git.
    expect(await github.file(file)).toBe(compose("wiki:1.1.0"));
    expect(await github.log()).toEqual(commits);

    world.startMain();
    await main.until(
      ({ dens }) => dens.role === "main" && dens.home?.connected,
      "the home den",
    );
    const seen = await main.until(
      ({ operations }) =>
        operations.find(
          ({ title, action, from, status }) =>
            title === "Update Wiki" &&
            action === "update" &&
            from === "the home den" &&
            status !== "running",
        ),
      "the update of the home den in the history",
    );
    expect(seen).toMatchObject({ status: "succeeded" });
    const app = await main.until(({ apps }) => {
      const found = apps.find(({ id }) => id === "home/wiki");
      return (
        found?.services.some(({ image }) => image === "wiki:1.1.0") && found
      );
    }, "the new version of Wiki in the main den");
    expect(app).toMatchObject({
      ...{ state: "running", updateAvailable: false },
      services: [{ name: "web", image: "wiki:1.1.0" }],
    });
  }, 60_000);

  test("a machine can be left out, and isn't trusted then", async () => {
    const { main, home } = world;
    const trusts = () => world.trustsHome("garage");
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
    const told = pushes.deliveries.slice(before).map(({ message }) => message);
    expect([...new Set(told.map(({ title }) => title))]).toEqual([
      "Open SnakeDen on this device",
    ]);
    goOn();
    expect((await main.endOf(id)).status).toBe("succeeded");
    // It can come back, with a new key.
    const again = await main.change("/api/home-den/add", { machine: "home" });
    expect(again).toMatchObject({ status: "succeeded" });
    expect(await home.logIn()).toBe(200);
  }, 60_000);

  test("without it, nothing is left of the trust", async () => {
    const { main, github } = world;
    // Its own page would leave the trust behind.
    const { installed } = await main.app(homeId);
    const asApp = await main.post("/api/apps/remove", {
      ...{ id: homeId, installed, keepData: false, fromGit: true },
    });
    expect(asApp.status).toBe(409);
    const data = join(world.folder, "main-den");
    const kept = join(world.folder, "old-backup");
    await world.stopMain();
    cpSync(data, kept, { recursive: true });
    world.startMain();
    const token = world.homeToken();

    const done = await main.change("/api/home-den/remove");
    expect(done).toMatchObject({ status: "succeeded" });
    expect((await main.read())!.dens).not.toHaveProperty("home");
    expect(world.imageOf("home", homeApp)).toBeUndefined();
    await expect(github.file(`${homeId}/compose.yaml`)).rejects.toThrow();
    expect(machines.some(world.trustsHome)).toBe(false);
    expect(existsSync(join(world.folderOf("home"), "apps", homeApp))).toBe(
      false,
    );

    // An old backup knows it again, but not under the login of now.
    await world.stopMain();
    world.setLogin({ sessionKey: "z".repeat(32) });
    rmSync(data, { recursive: true });
    cpSync(kept, data, { recursive: true });
    world.startMain();
    expect(await main.logIn()).toBe(200);
    await main.until(
      ({ dens }) =>
        dens.role === "main" && dens.home?.addAgain === "login-changed",
      "the home den that has to be added again",
    );
    expect(await askWith(token)).toBe(401);
    await Bun.sleep(500);
    expect(machines.some(world.trustsHome)).toBe(false);
  }, 60_000);

  test("when its machine is thrown out, nobody trusts the home den on it anymore", async () => {
    const { main } = world;
    await main.until(
      ({ machines }) => machines.every(({ online }) => online),
      "the machines",
    );
    const done = await main.change("/api/home-den/add", { machine: "home" });
    expect(done).toMatchObject({ status: "succeeded" });
    while (!world.trustsHome("garage")) await Bun.sleep(20);
    const token = world.homeToken();
    const oldKey = await notificationKey();
    expect(
      (await main.post("/api/machines/expel", { id: "home" })).status,
    ).toBe(204);
    await main.until(({ dens }) => !("home" in dens), "no home den");
    expect(await askWith(token)).toBe(401);
    while (world.trustsHome("garage")) await Bun.sleep(20);
    expect(await notificationKey()).not.toBe(oldKey);
  }, 60_000);

  async function notificationKey(): Promise<string> {
    const answer = await fetch(`${world.main.at}/api/notifications/key`, {
      headers: { cookie: world.main.cookie() },
    });
    return ((await answer.json()) as { key: string }).key;
  }

  /** What the main den answers to whoever has this token. */
  async function askWith(token: string): Promise<number> {
    const answer = await fetch(`${world.main.at}/api/home-den/shared`, {
      headers: { authorization: `Bearer ${token}` },
    });
    await answer.body?.cancel();
    return answer.status;
  }
});
