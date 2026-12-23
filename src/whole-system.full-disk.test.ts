// A machine whose disk is so full that not even a record fits. As root, on a real btrfs:
//
//   DISK_TEST=1 bun test src/whole-system.full-disk.test.ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobStore } from "./agent/store.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const isAsked = process.env.DISK_TEST !== undefined;

function must(...command: string[]): void {
  const { exitCode, stderr } = Bun.spawnSync(command);
  if (exitCode !== 0) throw new Error(`${command.join(" ")}: ${stderr}`);
}

const wiki = (version: number) => ({
  [`${machineId}/wiki/compose.yaml`]: `services:
  web:
    image: wiki:${version}.0.0
    restart: unless-stopped
    volumes: ["\${APP_DATA}/pages:/data"]
`,
});

const pretended = mkdtempSync(join(tmpdir(), "pretended-"));
let system: WholeSystem;
beforeAll(async () => {
  if (!isAsked) return;
  system = await wholeSystem(
    { [`${machineId}/machine.toml`]: "", ...wiki(1) },
    // What stands for the rest of the machine isn't on this disk.
    { environment: { REAL_SPACE: "1", PRETEND_AT: pretended } },
  );
  const image = join(system.folder, "disk");
  must("truncate", "--size", "2G", image);
  must("mkfs.btrfs", "--quiet", image);
  mkdirSync(system.agentFolder);
  must("mount", "-o", "loop", image, system.agentFolder);
  await system.join();
  system.startAgent();
}, 60_000);
afterAll(async () => {
  rmSync(pretended, { recursive: true });
  if (!isAsked) return;
  await system.killAgent();
  // What the agent had just started, such as Git, ends a moment after it.
  const end = Date.now() + 20_000;
  const isFree = () =>
    Bun.spawnSync(["umount", system.agentFolder]).exitCode === 0;
  while (!isFree()) {
    if (Date.now() > end) must("umount", system.agentFolder);
    await Bun.sleep(200);
  }
  await system.stop();
}, 40_000);

/** Writes until not a single byte fits anymore. */
function fill(): void {
  const { agentFolder } = system;
  for (let i = 0; i < 5; i++) {
    const file = join(agentFolder, `filler-${i}`);
    Bun.spawnSync(["sh", "-c", `cat /dev/zero > ${file}`]);
    must("sync", "--file-system", agentFolder);
  }
  const some = "x".repeat(8192);
  expect(() => writeFileSync(join(agentFolder, "more"), some)).toThrow(
    "ENOSPC",
  );
  rmSync(join(agentFolder, "more"), { force: true });
}

test.skipIf(!isAsked)(
  "the agent starts on a full disk, makes room, and says so afterwards",
  async () => {
    const pages = join(system.agentFolder, "apps/wiki/pages");
    for (const version of [1, 2, 3, 4]) {
      if (version > 1) {
        await system.github.push("main", wiki(version));
        await system.post("/api/config/check", { id: `agent:${machineId}` });
      }
      await system.until(
        ({ configSources: [one] }) => one?.changes.length === 1,
        `version ${version} in Git`,
      );
      const done = await system.change(
        "/api/config/apply",
        await system.applyAll(),
      );
      expect(done).toMatchObject({ status: "succeeded" });
      // Each version writes everything anew, so each snapshot needs room of its own.
      must(
        ...["dd", "if=/dev/urandom", `of=${pages}/all`, "bs=1M", "count=200"],
      );
    }
    await system.killAgent();
    // The full disk has also interrupted something.
    new JobStore(system.agentFolder).add(
      "interrupted",
      { kind: "back-up", target: "drive" },
      true,
    );
    fill();

    system.startAgent();
    const entry = await system.until(
      ({ operations }) =>
        operations.find(({ action }) => action === "make-space"),
      "the entry in the history",
      60_000,
    );
    expect(entry).toMatchObject({
      status: "succeeded",
      outcome:
        "Removed 2 old snapshots on Home server, because its disk was almost full",
    });
    await system.until(
      ({ machines: [one], apps: [app] }) =>
        one?.online && app?.earlier?.length === 1 && app.state === "running",
      "the machine with its app",
    );
    await system.until(
      () =>
        new JobStore(system.agentFolder).read("interrupted")?.status ===
        "failed",
      "the end of what was interrupted",
    );
    // And it can be changed again.
    const undone = await system.change("/api/apps/undo", {
      id: `${machineId}/wiki`,
      ...(await system.until((state) => {
        const app = system.app("wiki")(state);
        const [earlier] = app?.earlier ?? [];
        return earlier && { earlier: earlier.id, installed: app!.installed! };
      }, "the last undo")),
    });
    expect(undone).toMatchObject({ status: "succeeded" });
  },
  180_000,
);
