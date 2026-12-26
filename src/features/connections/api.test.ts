import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { startDen } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { Operation } from "../../core/types.ts";
import { sampleHomelab } from "../../drivers/sample/index.ts";
import { appSettings } from "../apps/settings-api.ts";
import { connectionsApi } from "./api.ts";
import { wordsFor } from "./day-strip.tsx";
import { ConnectionHistory } from "./history.ts";
import type { ConnectionPage } from "./shared.ts";

let stop: AbortController;
let database: ReturnType<typeof openTestDatabase>;
let den: ReturnType<typeof startDen>;
let history: ConnectionHistory;
let hasOwnApp: boolean;

beforeEach(async () => {
  stop = new AbortController();
  database = openTestDatabase();
  hasOwnApp = true;
  history = new ConnectionHistory(database);
  const { care, ...systems } = sampleHomelab("homelab", 0.002);
  den = startDen(
    { ...systems, database, onEvents: (...all) => history.happened(...all) },
    stop.signal,
  );
  care.start(den, stop.signal);
  const isReady = () => {
    const { connections, apps } = den.state.read();
    return (
      connections.length > 6 &&
      connections.every(({ answeredAt }) => answeredAt) &&
      apps.some(({ settingsInGit }) => settingsInGit)
    );
  };
  while (!isReady()) await Bun.sleep(5);
  history.look(den.state.read(), Date.now());
});
afterEach(() => stop.abort());

const api = () =>
  connectionsApi({
    history,
    findOwnApp: () =>
      hasOwnApp
        ? den.state.read().apps.find(({ name }) => name === "SnakeDen")
        : undefined,
    secrets: appSettings(den),
  })(den);

async function ask<T>(
  path: "test" | "replace-token" | "one",
  body: Record<string, unknown>,
): Promise<T | string> {
  const routes = api()[`/api/connections/${path}`]!;
  const url = `http://den/?${new URLSearchParams(body as never)}`;
  const request =
    path === "one"
      ? new Request(url)
      : new Request(url, { method: "POST", body: JSON.stringify(body) });
  try {
    const handler = path === "one" ? routes.GET! : routes.POST!;
    const answer = await handler(request, undefined as never);
    return (await answer.json()) as T;
  } catch (error) {
    if (error instanceof Problem) return error.message;
    throw error;
  }
}
const pageOf = async (id: string) =>
  (await ask<ConnectionPage>("one", { id })) as ConnectionPage;

test("each connection has a page, and an unknown one says so", async () => {
  const github = await pageOf("github");
  expect(github).toMatchObject({
    tokenApp: "cloud-server/snakeden",
    tokens: [{ name: "GITHUB_TOKEN" }, { name: "GITHUB_MACHINES_TOKEN" }],
    link: { label: "Open GitHub" },
  });
  expect(github).not.toHaveProperty("without");
  const machine = await pageOf("machine/home-server");
  expect(machine.tokens).toEqual([]);
  expect(machine.tokenApp).toBeUndefined();
  const drive = await pageOf("backups/home-server/Google Drive");
  expect(drive.facts.map(({ name }) => name)).toContain("Last good backup");
  expect(await ask("one", { id: "nowhere" })).toContain("doesn't exist");
});

test("a test says how long it took, or why it didn't work", async () => {
  const answer = { tookMs: expect.any(Number) };
  expect(await ask("test", { id: "ntfy" })).toEqual(answer);
  expect(await ask("test", { id: "backups/home-server/Google Drive" })).toEqual(
    answer,
  );
  expect(await ask("test", { id: "backups/home-server/USB disk" })).toContain(
    "isn't plugged in",
  );
  expect(await ask("test", { id: "machine/workshop-server" })).toContain(
    "doesn't answer",
  );
});

test("a new token is in nothing but the file of secrets, and there encrypted", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const value = "ghp_a_new_one_that_nobody_sees";
  const tokens = [{ name: "GITHUB_TOKEN", value }];
  const wanted = { id: "github", tokens };
  const started = (await ask<Operation>("replace-token", wanted)) as Operation;
  expect(started.target.id).toBe("cloud-server/snakeden");
  const find = () =>
    den.state.read().operations.find(({ id }) => id === started.id)!;
  while (find().status === "running") await Bun.sleep(5);
  expect(find().status).toBe("succeeded");
  const page = await pageOf("github");
  expect(page.events[0]!.text).toBe('Saved "Change the settings of SnakeDen"');
  const tables = ["operations", "connection_events", "connection_states"];
  const rows = tables.map((name) =>
    database.query(`SELECT * FROM ${name}`).all(),
  );
  const all = [rows, page, den.state.read(), log.mock.calls];
  expect(JSON.stringify(all)).not.toContain(value);
  log.mockRestore();
});

test("nothing is saved with a token that doesn't work, or without a place for it", async () => {
  const attempt = (
    value: string,
    { id = "github", name = "GITHUB_TOKEN" } = {},
  ) => ask("replace-token", { id, tokens: [{ name, value }] });
  expect(await attempt("wrong_token_for_github")).toContain("doesn't accept");
  expect(await attempt("two words and a few more")).toContain(
    "token isn't complete",
  );
  expect(await attempt("ghp_good_enough_for_it", { id: "machine/home-server" })) //
    .toContain("no token");
  expect(await attempt("ghp_good_enough_for_it", { name: "UNKNOWN" })) //
    .toContain("comes from somewhere else");
  const twice = { name: "GITHUB_TOKEN", value: "ghp_good_enough_for_it" };
  for (const tokens of [undefined, "text", [null], [{}], [twice, twice]]) {
    expect(await ask("replace-token", { id: "github", tokens })) //
      .toContain("request isn't valid");
  }
  hasOwnApp = false;
  expect(await attempt("ghp_good_enough_for_it")).toContain("isn't an app");
  expect((await pageOf("github")).tokenNote).toContain("where it runs");
  expect(den.state.read().operations).toEqual([]);
});

test("the strip says in words what its colours mean", () => {
  const minute = 60_000;
  const words = (failedMs: number, unknownMs = 0) =>
    wordsFor({ hours: [], failedMs, unknownMs });
  expect(words(0)).toBe("Worked all the time");
  expect(words(0, minute)).toBe("Worked all the time");
  expect(words(4 * minute)).toBe("Failed for 4 min");
  expect(words(0, 180 * minute)).toBe("No record for 3 hr");
  expect(words(90 * minute, 180 * minute)).toBe(
    "Failed for 1 hr, no record for 3 hr",
  );
});
