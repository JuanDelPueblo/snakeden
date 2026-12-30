import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  containerJobs,
  containerService,
  problemOfMount,
  requireFolder,
  supervise,
} from "./container.ts";
import type { Run } from "./run.ts";

let folder: string;
let stopping: AbortController;
let running: Promise<void>;
let said: string[];
let problem: string | undefined;
const at = () => join(folder, "service");
const inFolder = (name: string) => join(folder, name);

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "container-"));
  stopping = new AbortController();
  said = [];
  problem = undefined;
});
afterEach(async () => {
  stopping.abort();
  await running;
  rmSync(folder, { recursive: true });
});

function start(script: string) {
  running = supervise(
    {
      command: ["sh", "-c", `echo x >> ${inFolder("starts")}; ${script}`],
      hasJoined: () => existsSync(inFolder("state.json")),
      findProblem: async () => problem,
      cannotRun: 78,
      say: (line) => said.push(line),
      ...{ at: at(), everyMs: 5, pauseMs: 5 },
    },
    stopping.signal,
  );
  return containerService(at());
}
const starts = () =>
  existsSync(inFolder("starts"))
    ? readFileSync(inFolder("starts"), "utf8").length / 2
    : 0;
async function until(look: () => unknown) {
  while (!(await look())) await Bun.sleep(5);
}

test("waits for a den, and lets a command stop and start the agent", async () => {
  const service = start("exec sleep 100");
  await until(() => said.length > 0);
  await Bun.sleep(50);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("Add machine");
  expect(await service.isRunning()).toBeFalse();

  // As `snakeden join` does it.
  await service.stop();
  writeFileSync(inFolder("state.json"), "");
  await Bun.sleep(50);
  expect(starts()).toBe(0);
  await service.install();
  await until(service.isRunning);
  // The shell runs already, and writes this a moment later.
  await until(() => starts() === 1);

  await service.restart();
  await until(() => starts() === 2);
  await until(service.isRunning);
  await service.stop();
  expect(await service.isRunning()).toBeFalse();
  await Bun.sleep(50);
  expect(starts()).toBe(2);
});

test("starts an agent again that has crashed, but not one that can't run", async () => {
  writeFileSync(inFolder("state.json"), "");
  const service = start(`[ -e ${inFolder("broken")} ] && exit 78; exit 1`);
  await until(() => starts() > 2);
  writeFileSync(inFolder("broken"), "");
  await until(() => existsSync(join(at(), "held")));
  const before = starts();
  await Bun.sleep(50);
  expect(starts()).toBe(before);
  await service.restart();
  await until(() => starts() > before);
});

test("says what is wrong with the container, and goes on when it's right", async () => {
  problem = "The folder is wrong.";
  writeFileSync(inFolder("state.json"), "");
  start("exec sleep 100");
  await until(() => said.length > 0);
  expect(said).toEqual(["The folder is wrong."]);
  expect(starts()).toBe(0);
  problem = undefined;
  await until(() => starts() === 1);
});

test("a job goes on without the agent", async () => {
  running = Promise.resolve();
  const jobs = containerJobs(["sh", "-c", 'sleep "0.$2"', "sh"], at());
  await jobs.start("3");
  expect(await jobs.isRunning("3")).toBeTrue();
  expect(await jobs.isRunning("4")).toBeFalse();
  await until(async () => !(await jobs.isRunning("3")));
});

test("the folder has to have the same path on the machine", async () => {
  running = Promise.resolve();
  const data = "/mnt/tank/apps/snakeden";
  const docker =
    (...sources: string[]): Run =>
    async ([, command]) => ({
      ...{ code: 0, error: "" },
      out:
        command === "ps"
          ? sources.map((_, i) => `id${i}\n`).join("")
          : JSON.stringify(
              sources.map((Source) => ({
                Mounts: [{ Source, Destination: data }],
              })),
            ),
    });
  expect(await problemOfMount(docker(data), data)).toBeUndefined();
  expect(await problemOfMount(docker("/mnt/tank/other"), data)).toContain(
    "the same path",
  );
  expect(await problemOfMount(docker(), data)).toContain("the same path");
  expect(await problemOfMount(docker(data, data), data)).toContain("Two");
  const broken: Run = async () => ({ code: 1, out: "", error: "" });
  expect(await problemOfMount(broken, data)).toContain("docker.sock");
  requireFolder(data);
  for (const wrong of ["/var/lib/snakeden", "/mnt/tank", "/mnt/tank/"]) {
    expect(() => requireFolder(wrong)).toThrow("on a pool");
  }
});
