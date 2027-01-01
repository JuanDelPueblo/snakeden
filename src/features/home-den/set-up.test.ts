import { expect, test } from "bun:test";
import type { App } from "../../core/types.ts";
import { homeFiles } from "./files.ts";
import { removeHome, type SetUpOptions, updateHome } from "./set-up.ts";

const image = "ghcr.io/example/snakeden:1.0.0";
const next = "ghcr.io/example/snakeden:1.1.0";
const now = homeFiles({
  ...{ image, mainUrl: "https://den.example.com" },
  url: "https://home.den.example.com",
})["compose.yaml"]!;
const own = "networks: { default: { gw_priority: 1 }, den: {} }";
const old = now
  .replace(own, "networks: [proxy]")
  .replace(/^ {2}den:$/m, "  proxy:");

const traefik = (networks: string) => `services:
  traefik: { image: "traefik:v3.8.3", networks: ${networks} }
networks: { proxy: { external: true }, den: { external: true } }
`;
const ready = traefik("{ proxy: {}, den: { ipv4_address: 172.30.254.2 } }");

/** Updates a home den with this file, and answers with what Git has then, or why it doesn't work. */
async function update(compose: string, traefik: string, isBehind = false) {
  const git = new Map([
    ["home/machine.toml", ""],
    ["home/home-den/compose.yaml", compose],
    ["home/home-den/app.toml", 'updates = "ask"\n'],
    ["home/traefik/compose.yaml", traefik],
  ]);
  const github = {
    readConfig: async () => ({ files: git, others: [] }),
    async changeFiles(
      files: { file: string; change: (text: string) => string }[],
    ) {
      const changed = files.map(({ file, change }) => {
        const path = file.replace(/^.*:/, "");
        return [path, change(git.get(path)!)] as const;
      });
      for (const [path, text] of changed) git.set(path, text);
    },
  };
  const app = { id: "home/home-den", machineId: "home", services: [] };
  const door = {
    ...{ id: "home/traefik", machineId: "home", updateAvailable: isBehind },
    services: [{ image: "traefik:v3.8.3" }],
  };
  const driver = { checkConfig: async () => {}, changeApp: async () => {} };
  const state = {
    read: () => ({
      apps: [app, door],
      machines: [{ id: "home", name: "Home server" }],
    }),
    updatesDriver: () => github,
    find: () => ({ driver }),
  };
  const options = { den: { state }, repo: "someone/config" };
  try {
    await updateHome(
      options as unknown as SetUpOptions,
      app as unknown as App,
      next,
      { step() {} } as never,
    );
  } catch (error) {
    // Nothing is half done then.
    expect(git.get("home/home-den/compose.yaml")).toBe(compose);
    return (error as Error).message;
  }
  return git.get("home/home-den/compose.yaml");
}

test("a home den from before moves once Traefik is there", async () => {
  expect(old).toContain("networks: [proxy]");
  expect(await update(old, traefik("[proxy]"))).toContain(
    "Add that to home/traefik/compose.yaml, update Traefik, and try again.",
  );
  expect(await update(old, ready, true)).toContain(
    "Update Traefik on Home server.",
  );
  const moved = await update(old, ready);
  expect(moved).toContain(own);
  expect(moved).toContain("\n  den:\n    external: true");
  expect(moved).not.toContain("proxy");
});

test("one that has moved gets its version, whatever Traefik waits for", async () => {
  expect(await update(now, ready, true)).toBe(now.replace(image, next));
});

test("a machine that is only just back is asked again before its app counts as gone", async () => {
  const appId = "home/home-den";
  const machine = { id: "home", name: "Home server", online: true };
  let looks = 0;
  const removed: string[] = [];
  const driver = {
    checkConfig: async () => {},
    removeApp: async (id: string) => void removed.push(id),
  };
  const entry = { id: appId, installed: "1", canRemove: true };
  const state = {
    read: () => ({
      apps: [],
      // The machine is there first, and then its apps.
      machines: [{ ...machine, capabilities: looks > 1 ? ["apps"] : [] }],
    }),
    updatesDriver: () => ({ removeFolder: async () => {} }),
    find: () => (++looks > 2 ? { entry, driver } : undefined),
    appsDrivers: () => [{ ...driver, isFor: () => true }],
  };
  const options = {
    den: { state },
    repo: "someone/config",
    main: {
      require: () => ({ appId, machineId: "home" }),
      save: () => {},
    },
    timing: { arrivalMs: 2000, askMs: 1 },
  };
  await removeHome(options as unknown as SetUpOptions, { step() {} } as never);
  expect(removed).toEqual([appId]);
});
