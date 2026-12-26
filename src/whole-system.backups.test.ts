import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keyFileIn } from "./agent/age-key.ts";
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
    expect(files.steps.at(-1)?.title).toStartWith("The copy is in ");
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
    expect(done).toMatchObject({
      status: "succeeded",
      restores: { difference: asked.asks, backup: request.backup },
    });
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
      ...{ status: "stopped", steps: [{ status: "stopped" }] },
    });
    goOn();
    const late = await system.post("/api/backups/stop", { id: vault });
    expect(late.status).toBe(409);
    expect(existsSync(join(system.agentFolder, "copies"))).toBe(true);
  },
  30_000,
);

testWithSops(
  "files come back while a backup runs, and the next den sees how both end",
  async () => {
    writeFileSync(note(), "newer");
    rmSync(join(system.agentFolder, "apps/wiki/incomplete"));
    const { backups } = await listed();
    const goOn = system.holdBackups();
    const backup = await system.begin("/api/backups/run", {
      ...{ id: vault, action: "back-up" },
    });
    await system.until(
      (state) => own(state).targets[0]?.busy,
      "the backup that runs",
    );
    const files = await system.change("/api/backups/restore-files", {
      ...{ target: vault, backup: backups[0]!.id, path: "note" },
    });
    expect(files).toMatchObject({ status: "succeeded" });

    await system.stopDen();
    await system.startDen();
    goOn();
    expect(await system.endOf(backup)).toMatchObject({ status: "succeeded" });
  },
  30_000,
);

testWithSops(
  "the next den goes on with a restore of an app",
  async () => {
    const { backups } = await listed();
    const goOn = system.holdDocker();
    const id = await system.begin("/api/backups/restore-app", {
      ...{ item: "app:wiki", target: vault, backup: backups[0]!.id },
      version: "now",
    });
    await system.until(
      ({ operations }) => operations.find((one) => one.id === id)?.steps.length,
      "the first step",
    );
    await system.stopDen();
    await system.startDen();
    goOn();
    const end = await system.endOf(id);
    expect(end).toMatchObject({ status: "succeeded" });
    const titles = end.steps.map(({ title }) => title);
    expect(titles).toEqual([...new Set(titles)]);
  },
  30_000,
);

testWithSops(
  "a second account with the same name leaves the first one alone",
  async () => {
    const add = (name: string, token: string) =>
      system.change("/api/backups/targets", {
        ...{ machine: machineId, name, kind: "cloud", path: "backups/x" },
        schedule: "0 3 * * *",
        rclone: `[drive]\ntype = drive\ntoken = {"refresh_token":"${token}"}\n`,
      });
    const before = (await system.github.log()).length;
    expect(await add("Sam", "of-sam")).toMatchObject({ status: "succeeded" });
    // Whoever reads Git in between never sees half of it.
    expect(await system.github.log()).toHaveLength(before + 1);
    expect(await add("Ada", "of-ada")).toMatchObject({ status: "succeeded" });

    const toml = await system.github.file(`${machineId}/machine.toml`);
    expect(toml).toContain('path = "drive:backups/x"');
    expect(toml).toContain('path = "drive-2:backups/x"');
    const sealed = await system.github.file(`${machineId}/backup/rclone.conf`);
    const file = join(system.agentFolder, "sealed.conf");
    writeFileSync(file, sealed);
    const opened = Bun.spawnSync(
      [
        ...["sops", "decrypt", "--input-type", "binary"],
        ...["--output-type", "binary", file],
      ],
      {
        env: {
          ...process.env,
          SOPS_AGE_KEY_FILE: keyFileIn(system.agentFolder),
        },
      },
    ).stdout.toString();
    expect(opened).toMatch(
      /^\[drive\]\n[^[]*of-sam[^[]*\[drive-2\]\n[^[]*of-ada/,
    );
  },
  30_000,
);
