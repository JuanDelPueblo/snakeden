import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { startDen } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { App, Operation } from "../../core/types.ts";
import { sampleHomelab } from "../../drivers/sample/index.ts";
import { readAccess, readAppsBehind } from "./access.ts";
import { appsApi } from "./api.ts";
import {
  type AppSettings,
  settingsApi,
  type SettingsFile,
} from "./settings-api.ts";

let stop: AbortController;
let database: ReturnType<typeof openTestDatabase>;
let den: ReturnType<typeof startDen>;

beforeEach(async () => {
  stop = new AbortController();
  database = openTestDatabase();
  den = startDen({ ...sampleHomelab("homelab", 0.002), database }, stop.signal);
  while (!den.state.read().apps.some(({ settingsInGit }) => settingsInGit)) {
    await Bun.sleep(5);
  }
});
afterEach(() => stop.abort());

const read = async (id: string) => (await readAll(id)).files;

async function readAll(id: string): Promise<AppSettings> {
  const request = new Request(`http://den?id=${id}`);
  const answer = await settingsApi(den)["/api/apps/settings"]!.GET!(
    request,
    undefined as never,
  );
  return (await answer.json()) as AppSettings;
}

/** Resolves to the finished change, or to why it was refused. */
async function post(
  body: Record<string, unknown>,
  path: "/api/apps/settings" | "/api/apps/action" = "/api/apps/settings",
): Promise<Operation | string> {
  const request = new Request("http://den", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const routes = { ...appsApi(den), ...settingsApi(den) };
  try {
    const answer = await routes[path]!.POST!(request, undefined as never);
    const { id } = (await answer.json()) as Operation;
    for (;;) {
      const now = den.state.read().operations.find((one) => one.id === id);
      if (now && now.status !== "running") return now;
      await Bun.sleep(5);
    }
  } catch (error) {
    if (error instanceof Problem) return error.message;
    throw error;
  }
}

const change = ({ file, version, text }: SettingsFile, to = text) => ({
  file,
  seen: version,
  text: to,
});

test("a change leaves no trace of its content in the history or the log", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const id = "home-server/syncthing";
  const [file] = await read(id);
  const text = file!.text.replace("Europe/Zurich", "hunter2");
  expect(await post({ id, files: [change(file!, text)] })).toMatchObject({
    status: "succeeded",
    title: "Change the settings of Syncthing",
    action: "settings",
  });
  expect((await read(id))[0]!.text).toBe(text);
  const rows = database.query("SELECT * FROM operations").all();
  expect(JSON.stringify([rows, log.mock.calls])).not.toContain("hunter2");
  log.mockRestore();
});

test("what can't work is refused before anything is saved", async () => {
  const id = "home-server/syncthing";
  const [file] = await read(id);
  const { text } = file!;
  const save = (...files: unknown[]) => post({ id, files });

  expect(await save(change(file!, `${text}\t- x`))).toMatch(/^Line \d+: /);
  expect(
    await save(change(file!, text.replace("environment", "enviroment"))),
  ).toBe(`Line 5: "enviroment" isn't allowed here.`);
  expect(await save(change(file!))).toContain("exactly these settings");
  expect(await save({ ...change(file!, `${text}#`), seen: "old" })).toContain(
    "has changed since you opened it",
  );
  const [other] = await read("home-server/immich");
  expect(await save(change(other!, "services: {}"))).toContain(
    "isn't made from this file",
  );
  expect(await save()).toContain("isn't valid");
  expect(await save(change(file!, "a"), change(file!, "b"))).toContain(
    "isn't valid",
  );
  expect(den.state.read().operations).toEqual([]);
  expect((await read(id))[0]!.text).toBe(text);
});

test("an app can't move to an address below that of SnakeDen", async () => {
  const id = "home-server/jellyfin";
  const files = await read(id);
  const file = files.find(({ path }) => path.endsWith("traefik.yaml"))!;
  const move = (host: string) =>
    post({
      id,
      files: [change(file, file.text.replace("jellyfin.example.com", host))],
    });
  const home = {
    ...{ url: "https://home.den.example.com", appId: "", machineId: "" },
    ...{ connected: true, machines: [] },
  };
  den.state.setDens({ role: "main", home });
  expect(await move("films.den.example.com")).toContain(
    "films.den.example.com is below den.example.com.",
  );
  expect(den.state.read().operations).toEqual([]);
});

test("what else Git has must have been seen", async () => {
  const id = "home-server/grafana";
  const [file] = await read(id);
  const files = [change(file!, `${file!.text}# mine\n`)];
  const more = "Git has other changes for Grafana by now";
  expect(await post({ id, files })).toStartWith(more);
  expect(await post({ id, files, otherChanges: "old" })).toStartWith(more);
  expect(await post({ id, files, otherChanges: "clock" })).toMatchObject({
    status: "succeeded",
  });
});

test("settings that didn't arrive can be used later, also when the app is down", async () => {
  const id = "cloud-server/uptime-kuma";
  const app = () => den.state.read().apps.find((one) => one.id === id)!;
  const action = (body: object) => post({ id, ...body }, "/api/apps/action");
  await action({ action: "stop" });
  const [file] = await read(id);
  const text = file!.text.replace("Europe/Zurich", "Europe/Paris");
  expect(await post({ id, files: [change(file!, text)] })).toMatchObject({
    status: "failed",
    problem: expect.stringContaining("Git has the new settings, but"),
  });
  const waiting = app().updates![0]!;
  expect(waiting).toMatchObject({ settings: true, accepted: true });
  expect(await action({ action: "update" })).toContain("isn't the one you saw");
  const update = { id: waiting.id, commit: waiting.commit };
  expect(await action({ action: "update", update })).toMatchObject({
    status: "succeeded",
    title: "Change the settings of Uptime Kuma",
  });
  expect(app()).toMatchObject({ state: "running" });
  expect(app().updates).toBeUndefined();
});

test("a start that installs what else Git has must have been seen too", async () => {
  const id = "home-server/grafana";
  const { apps } = den.state.read();
  const { driver } = den.state.find("apps", id)!;
  const stopped = { state: "stopped" as const, actions: ["start" as const] };
  const show = (more: object) =>
    den.state.report(driver.id, {
      apps: apps.map((one) =>
        one.id === id ? { ...one, ...stopped, ...more } : one,
      ),
    });
  const change = spyOn(driver, "changeApp").mockResolvedValue();
  const start = (body: object = {}) =>
    post({ id, action: "start", ...body }, "/api/apps/action");
  show({ startInstalls: true });
  expect(await start()).toStartWith("Git has other changes for Grafana");
  expect(change).not.toHaveBeenCalled();
  expect(await start({ otherChanges: "clock" })).toMatchObject({
    status: "succeeded",
  });
  // Its containers are still there, and they start as they were.
  show({});
  expect(await start()).toMatchObject({ status: "succeeded" });
});

test("secrets are saved encrypted, and are in no answer, history or log", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const id = "home-server/syncthing";
  const secrets = [{ name: "API_KEY", value: "hunter2 hunter2" }];
  expect(await post({ id, files: [], secrets })).toMatchObject({
    status: "succeeded",
  });
  const answer = await settingsApi(den)["/api/apps/settings"]!.GET!(
    new Request(`http://den?id=${id}`),
    undefined as never,
  );
  const settings = (await answer.json()) as AppSettings;
  expect(settings.secrets).toEqual(["API_KEY"]);
  expect(settings.files.map(({ path }) => path.split("/").at(-1))).toEqual([
    "compose.yaml",
    "app.toml",
    "traefik.yaml",
  ]);
  const rows = database.query("SELECT * FROM operations").all();
  const seen = JSON.stringify([settings, rows, den.state.read()]);
  expect(seen + JSON.stringify(log.mock.calls)).not.toContain("hunter2");
  log.mockRestore();

  const save = (...secrets: unknown[]) => post({ id, files: [], secrets });
  expect(await save({ name: "A B", value: "x" })).toContain("only letters");
  expect(await save({ name: "A", value: "" })).toContain("needs a value");
  const [one] = secrets;
  expect(await save(one, one)).toContain("only one value");
  const file = "example/homelab@main:home-server/immich/secrets.env";
  const typed = { file, seen: "", text: "DB_PASSWORD=plain" };
  expect(await post({ id: "home-server/immich", files: [typed] })).toContain(
    "isn't made from this file",
  );
});

test("the page knows the ports that lead past the address, and the apps behind a login", async () => {
  const git = {
    async readConfig() {
      const files = new Map([
        ["home/machine.toml", ""],
        [
          "home/hass/compose.yaml",
          "services: { hass: { image: hass:1.0.0, network_mode: host } }",
        ],
        ["home/hass/app.toml", 'ports = ["8123/tcp"]'],
        [
          "home/hass/traefik.yaml",
          "http: { routers: { hass: { rule: Host(`hass.example.com`), service: hass, middlewares: [door] } } }",
        ],
        ["home/door/compose.yaml", "services: { door: { image: door:1.0.0 } }"],
        ["home/door/app.toml", 'provides = "login"\nmiddleware = "door"'],
      ]);
      return { commit: "a", files };
    },
  };
  const app = (id: string) =>
    ({ id: `home/${id}`, services: [{ image: `${id}:1.0.0` }] }) as App;
  expect((await readAccess(app("hass"), git))!.ports).toEqual(["8123/tcp"]);
  expect(await readAppsBehind(app("door"), git)).toEqual(["Hass"]);
  expect(await readAppsBehind(app("hass"), git)).toEqual([]);
});
