import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Backup, BackupEntry, DenState } from "./core/types.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const compose = `services:
  web:
    image: wiki:1.0.0
    restart: unless-stopped
    volumes: ["\${APP_DATA}/db:/data"]
    labels:
      homepage.name: Wiki
`;
const password = "abcd-efgh-jkmn-pqrs-tuvw-xyz2-3456";
const vault = `${machineId}/Vault`;
const testWithSops = test.skipIf(!Bun.which("sops"));

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem({
    [`${machineId}/machine.toml`]: 'pools = ["tank"]\n',
    [`${machineId}/wiki/compose.yaml`]: compose,
  });
  await system.join();
  system.startAgent();
  await system.until(system.app("wiki"), "the app in Git");
  await system.change("/api/config/apply", await system.applyAll());
}, 30_000);
afterAll(() => system.stop());

const own = ({ backups }: DenState) => backups[0]!;
const note = () => join(system.agentFolder, "apps/wiki/note");
const listed = () =>
  system.get<{ backups: Backup[] }>(
    `/api/backups/list?machine=${machineId}&item=app:wiki`,
  );

test("before anybody has set them up, there are no backups and no alerts", async () => {
  const state = await system.until(
    (state) => (state.backups[0]?.items.length ? state : undefined),
    "what could be lost",
  );
  expect(own(state)).toMatchObject({
    ...{ machineId, hasPassword: false, targets: [] },
    items: [{ id: "app:wiki", name: "Wiki", appId: `${machineId}/wiki` }],
  });
  expect(state.alerts).toEqual([]);
});

testWithSops(
  "a place for backups is set up from the app, and the first one begins",
  async () => {
    writeFileSync(note(), "first");
    const wanted = {
      ...{ machine: machineId, name: "Vault", kind: "folder" },
      ...{ path: "/mnt/tank/backups", schedule: "0 3 * * *" },
    };
    const refused = await system.post("/api/backups/targets", wanted);
    expect(refused.status).toBe(400);
    const wrong = { ...wanted, password, path: "/mnt/usb/backups" };
    expect(await (await system.post("/api/backups/targets", wrong)).json()) //
      .toEqual({
        problem: expect.stringContaining('Add "usb" to pools'),
      });

    const done = await system.change("/api/backups/targets", {
      ...{ ...wanted, password },
    });
    expect(done).toMatchObject({ status: "succeeded", title: "Add Vault" });
    const toml = await system.github.file(`${machineId}/machine.toml`);
    expect(toml).toContain('[[backup.target]]\nname = "Vault"');
    const secrets = await system.github.file(`${machineId}/backup.env`);
    expect(secrets).toMatch(/^BACKUP_PASSWORD=ENC\[/);
    expect(JSON.stringify(done) + system.agentLog()).not.toContain(password);

    const state = await system.until(
      (state) => (own(state).targets[0]?.goodAt ? state : undefined),
      "the first backup",
    );
    expect(own(state)).toMatchObject({
      hasPassword: true,
      targets: [{ id: vault, kind: "folder", problems: [] }],
      items: [{ copies: [{ target: "Vault", at: expect.any(String) }] }],
    });
  },
  30_000,
);

testWithSops(
  "a backup is shown, opened and restored, and the way back stays",
  async () => {
    writeFileSync(note(), "second");
    const { backups } = await listed();
    expect(backups).toMatchObject([{ target: vault, item: "app:wiki" }]);
    const from = { target: vault, backup: backups[0]!.id };

    const query = new URLSearchParams({ ...from, path: "" });
    const { entries } = await system.get<{ entries: BackupEntry[] }>(
      `/api/backups/browse?${query}`,
    );
    expect(entries.map(({ name, kind }) => [name, kind]).toSorted()).toEqual([
      ["db", "folder"],
      ["note", "file"],
    ]);
    const outside = await system.get<{ problem: string }>(
      `/api/backups/browse?${new URLSearchParams({ ...from, path: "../.." })}`,
    );
    expect(outside.problem).toBeString();

    const files = await system.change("/api/backups/restore-files", {
      ...{ ...from, path: "note" },
    });
    expect(files.steps.at(-1)?.title).toStartWith("It's in ");
    expect(readFileSync(`${note()}.restored`, "utf8")).toBe("first");
    expect(readFileSync(note(), "utf8")).toBe("second");

    const restored = await system.change("/api/backups/restore-app", {
      ...{ ...from, item: "app:wiki", version: "now" },
    });
    expect(restored).toMatchObject({
      ...{ status: "succeeded", title: "Restore Wiki" },
      target: { kind: "app", id: `${machineId}/wiki` },
    });
    expect(readFileSync(note(), "utf8")).toBe("first");
    const app = system.app("wiki")(await system.read())!;
    expect(app.state).toBe("running");
    expect(app.earlier?.[0]?.before).toBe("restore");
  },
  30_000,
);

testWithSops(
  "a backup that misses something is restored only when somebody agrees",
  async () => {
    writeFileSync(join(system.agentFolder, "apps/wiki/incomplete"), "");
    const run = { id: vault, action: "back-up" };
    await system.change("/api/backups/run", run);
    const { backups } = await listed();
    const request = {
      ...{ item: "app:wiki", target: vault, backup: backups[0]!.id },
      version: "now",
    };
    const asked = await system.change("/api/backups/restore-app", request);
    expect(asked).toMatchObject({
      ...{ status: "failed", asks: "One file is missing in it." },
    });
    const done = await system.change("/api/backups/restore-app", {
      ...{ ...request, accepts: asked.asks },
    });
    expect(done).toMatchObject({ status: "succeeded" });
  },
  30_000,
);

testWithSops(
  "a backup that runs is shown and can be stopped",
  async () => {
    const goOn = system.holdBackups();
    const id = await system.begin("/api/backups/run", {
      ...{ id: vault, action: "back-up" },
    });
    await system.until(
      (state) => own(state).targets[0]?.busy,
      "the backup that runs",
    );
    expect((await system.post("/api/backups/stop", { id: vault })).status) //
      .toBe(204);
    expect(await system.endOf(id)).toMatchObject({
      ...{ status: "failed", problem: "It was stopped before it was done." },
    });
    goOn();
    expect(existsSync(join(system.agentFolder, "copies"))).toBe(true);
  },
  30_000,
);
