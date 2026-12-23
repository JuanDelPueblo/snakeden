import { afterEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { AgentMessage } from "./agent/protocol.ts";
import { newNonce } from "./agent/seal.ts";
import { addressesOf, Store } from "./agent/store.ts";
import { Client } from "./agent/command/client.ts";
import { contentId } from "./core/content-id.ts";
import { greet, reportOf } from "./drivers/agent/fake-agent.ts";
import type { Pace } from "./drivers/agent/pace.ts";
import {
  type Files,
  machineId,
  versionOf,
  wholeSystem,
  type WholeSystem,
} from "./whole-system.ts";

const app = (name: string, image: string, more = ""): Files => ({
  [`${machineId}/${name}/compose.yaml`]: `services:
  web:
    image: ${image}
    restart: unless-stopped
${more}`,
});
const machine = { [`${machineId}/machine.toml`]: "" };

let system: WholeSystem;
afterEach(() => system.stop());

/** A machine on which all of these run. */
async function startWith(files: Files, pace?: Partial<Pace>): Promise<void> {
  system = await wholeSystem({ ...machine, ...files }, { pace });
  await system.join();
  system.startAgent();
  await installAll();
}
async function installAll() {
  const done = await system.change(
    "/api/config/apply",
    await system.applyAll(),
  );
  expect(done).toMatchObject({ status: "succeeded" });
}
const now = async (name: string) => system.app(name)(await system.read());

test("a machine that somebody has taken over can't change the files of another one", async () => {
  const own = `${app("wiki", "wiki:1.0.0")[`${machineId}/wiki/compose.yaml`]}    environment: { A: "\${A}" }\n`;
  const secrets = "A=ENC[x]\nsops_mac=ENC[y]\n";
  const victim = "cloud-server/vault/compose.yaml";
  const files = {
    ...machine,
    [`${machineId}/wiki/compose.yaml`]: own,
    [`${machineId}/wiki/secrets.env`]: secrets,
    [victim]: "services: {}\n",
  };
  system = await wholeSystem(files);
  await system.join();
  const state = new Store(system.agentFolder).read()!;
  const connect = () =>
    greet(addressesOf(state)[0]!, {
      ...{ kind: "connect", keys: state.keys, denKey: state.denKey },
      ...{ machineId: state.machineId, run: newNonce() },
    });
  const commit = "a".repeat(40);
  const at = new Date().toISOString();
  const tell = (paths: Record<string, string>): AgentMessage => ({
    type: "apps",
    apps: {
      ...{ now: at, commit: { id: commit, message: "x" }, nextRuns: [] },
      apps: [
        {
          id: "wiki",
          about: { name: "Wiki", links: [], updates: "ask", jobs: [] },
          state: "running",
          services: [
            {
              ...{ name: "web", role: "service", image: "wiki:1.0.0" },
              state: "running",
            },
          ],
          deployed: { commit, folder: commit, at },
          ...{ snapshots: [], history: [] },
          files: Object.entries(paths).map(([path, text]) => ({
            ...{ path, id: contentId(text) },
          })),
        },
      ],
    },
  });
  const honest = { "compose.yaml": own, "secrets.env": secrets };

  // The den hangs up before it knows about such a file.
  for (const path of [
    `secrets/x/../../../../${victim}`,
    `../../${victim}`,
    `/${victim}`,
    "a//b",
    "./compose.yaml",
  ]) {
    const line = await connect();
    line.send(tell({ ...honest, [path]: files[victim]! }));
    await Promise.race([line.socket.closed, Bun.sleep(2000)]);
    expect(line.socket.isClosed()).toBe(true);
  }

  const line = await connect();
  line.send({ type: "report", report: reportOf() });
  line.send(tell(honest));
  const evil = "services: { web: { image: evil:1.0.0, privileged: true } }\n";
  void (async () => {
    for (;;) {
      const message = await line.hear();
      if (message.type !== "request") continue;
      const { id, request } = message;
      if (request.kind === "seal-secrets") {
        line.send({
          ...{ type: "sealed", id, text: evil },
          ...{ file: `../../${victim}` },
        });
      }
      const { kind } = request;
      line.send({ type: "job", job: { id, kind, status: "succeeded" } });
    }
  })().catch(() => {});
  await system.until(system.app("wiki"), "the app");
  await system.post("/api/apps/settings", {
    ...{ id: `${machineId}/wiki`, files: [] },
    secrets: [{ name: "A", value: "hello" }],
  });
  await Bun.sleep(500);
  expect(await system.github.file(victim)).toBe(files[victim]!);
  expect(
    system.github.requests.filter((one) => /^PUT .*cloud-server/.test(one)),
  ).toEqual([]);
}, 30_000);

test("config changes don't count as applied when an app failed, and SnakeDen waits", async () => {
  await startWith({
    ...app("wiki", "wiki:1.0.0"),
    ...app("den", "snakeden:1.0.0"),
  });
  await system.github.push("main", {
    ...app("wiki", "wiki:2.0.0-crashes"),
    ...app("den", "snakeden:2.0.0"),
  });
  const failed = await system.change(
    "/api/config/apply",
    await system.applyAll(),
  );
  expect(failed).toMatchObject({
    status: "failed",
    problem: expect.stringMatching(
      /^Wiki: .+ Den waits until this is solved\.$/,
    ),
  });
  expect(failed.steps.map(({ title, status }) => [title, status])).toEqual([
    ["Looking for newer changes", "succeeded"],
    ["Changing Wiki", "failed"],
  ]);
  expect(versionOf(await now("den"))).toBe("1.0.0");
}, 40_000);

test.each([
  ["2.0.0", "succeeded"],
  ["2.0.0-crashes", "failed"],
])(
  "SnakeDen's own update to %s ends as %s, whatever the next den was told before",
  async (version, status) => {
    await startWith(app("den", "snakeden:1.0.0"));
    await system.github.push("main", app("den", `snakeden:${version}`));
    const goOn = system.holdDocker();
    const id = await system.begin("/api/config/apply", await system.applyAll());
    await system.until(
      ({ apps }) => apps.some(({ isBusy }) => isBusy),
      "the update on the machine",
    );
    await system.stopDen();
    goOn();
    await system.startDen();
    expect((await system.endOf(id)).status).toBe(status as "failed");
    const left = status === "failed" ? "1.0.0" : version;
    await system.until(
      (state) => versionOf(system.app("den")(state)) === left,
      `version ${left}`,
    );

    // The same with a version from a registry.
    const next = "3.0.0";
    await system.github.push("main", app("den", "snakeden:1.0.0"));
    if (status === "succeeded") await installAll();
    else {
      // The den refuses whoever agrees to a page from before this.
      await system.post("/api/config/check", { id: `agent:${machineId}` });
      await system.until(
        ({ configSources: [one] }) => one!.changes.length === 0,
        "the look at Git",
      );
    }
    system.publish(
      `snakeden:${next}`,
      status === "failed" ? "crashes" : undefined,
    );
    const request = await system.update("den", next);
    const hold = system.holdDocker();
    const update = await system.begin("/api/apps/action", request);
    await system.until(
      ({ operations }) =>
        operations
          .find((one) => one.id === update)
          ?.steps.some(({ title }) => title === "Starting the app"),
      "the start of the new den",
    );
    await system.stopDen();
    hold();
    await system.startDen();
    expect((await system.endOf(update)).status).toBe(status as "failed");
    expect(await system.github.file(`${machineId}/den/compose.yaml`)).toContain(
      status === "failed" ? "snakeden:1.0.0\n" : `snakeden:${next}\n`,
    );
  },
  60_000,
);

test("a restart that never began isn't one that worked", async () => {
  const names = ["a", "b", "c", "d", "e"];
  await startWith(
    Object.assign({}, ...names.map((name) => app(name, `${name}:1.0.0`))),
  );
  const goOn = system.holdDocker();
  const ids: string[] = [];
  for (const name of names) {
    const id = `${machineId}/${name}`;
    ids.push(await system.begin("/api/apps/action", { id, action: "restart" }));
  }
  await system.until(
    ({ operations }) =>
      operations
        .find(({ id }) => id === ids[4])
        ?.steps.some(({ title }) => title.startsWith("Waiting until other")),
    "the restart that waits",
  );
  await system.killAgent();
  goOn();
  system.startAgent();
  expect(await system.endOf(ids[4]!)).toMatchObject({
    status: "failed",
    problem: expect.stringContaining("restarted before this was done"),
  });
  // This one was down already, so the machine has started it again.
  expect(await system.endOf(ids[0]!)).toMatchObject({ status: "succeeded" });
}, 40_000);

test("an update by itself waits for an automation of the app", async () => {
  const jobs = `  clean:
    image: cleaner:1.0.0
    profiles: ["job"]
`;
  await startWith({
    ...app("wiki", "wiki:1.0.0", jobs),
    [`${machineId}/wiki/app.toml`]:
      'updates = "auto"\n[[job]]\nname = "Clean up"\nservice = "clean"\n',
  });
  const goOn = system.holdJobs();
  const client = new Client(join(system.agentFolder, "run"));
  const job = client.request({ kind: "run-job", app: "wiki", job: "clean" });
  await system.until(
    (state) => system.app("wiki")(state)?.isBusy,
    "the automation",
  );
  system.publish("wiki:1.1.0");
  // Somebody who asks for it learns why it can't be, before anything is in Git.
  const refused = await system.change(
    "/api/apps/action",
    await system.update("wiki", "1.1.0"),
  );
  expect(refused.problem).toStartWith("An automation of Wiki is running.");
  await Bun.sleep(500);
  const { operations } = await system.read();
  expect(operations.filter(({ automatic }) => automatic)).toEqual([]);
  expect(await system.github.log()).toHaveLength(1);

  goOn();
  expect((await job).status).toBe("succeeded");
  const done = await system.until(
    ({ operations }) =>
      operations.find((one) => one.automatic && one.status !== "running"),
    "the update",
  );
  expect(done.status).toBe("succeeded");
}, 40_000);

test("what somebody pushes while the den writes a version isn't installed unseen", async () => {
  const more = "    cap_add: [CHOWN]\n";
  await startWith(
    app(
      "wiki",
      "wiki:1.0.0",
      '    environment: { A: "1" }\n    init: true\n    tty: true\n    stdin_open: true\n',
    ),
  );
  const rest =
    '    environment: { A: "1" }\n    init: true\n    tty: true\n    stdin_open: true\n';
  system.publish("wiki:2.0.0");
  const request = await system.update("wiki", "2.0.0");
  let isFirst = true;
  system.github.intercept((name, go) =>
    name.startsWith("PATCH /git/refs") && isFirst
      ? (async () => {
          isFirst = false;
          await system.github.push(
            "main",
            app("wiki", "wiki:1.0.0", rest + more),
          );
          return await go();
        })()
      : undefined,
  );
  const stopped = await system.change("/api/apps/action", request);
  expect(stopped).toMatchObject({
    status: "failed",
    problem: expect.stringContaining("also got other changes for Wiki"),
  });
  expect(versionOf(await now("wiki"))).toBe("1.0.0");

  // Now the page shows them, and somebody agrees.
  const shown = await system.until((state) => {
    const one = system.app("wiki")(state);
    return one?.otherChanges && one;
  }, "the other changes");
  expect(shown.otherChanges!.files[0]!.diff).toContain("cap_add");
  const again = await system.change(
    "/api/apps/action",
    await system.update("wiki", "2.0.0"),
  );
  expect(again.status).toBe("succeeded");
  expect(versionOf(await now("wiki"))).toBe("2.0.0");
}, 40_000);

test.each([
  ["before the den asks it", 0],
  ["when the den has just asked it", 40],
])(
  "Git goes back to the version that ran, not to one that never did, with a machine that dies %s",
  async (_, laterMs) => {
    // The den waits for a machine that is lost, for longer than this test does.
    await startWith(app("wiki", "wiki:1.0.0"), { graceMs: 1000, awayMs: 1000 });
    system.publish("wiki:2.0.0");
    const first = await system.update("wiki", "2.0.0");
    // The machine is gone as soon as Git has it.
    let versionsLeft = 1;
    system.github.intercept((name, go) =>
      name.startsWith("PATCH /git/refs") && versionsLeft-- > 0
        ? (async () => {
            const answer = await go();
            if (laterMs) setTimeout(() => void system.killAgent(), laterMs);
            else await system.killAgent();
            return answer;
          })()
        : undefined,
    );
    expect((await system.change("/api/apps/action", first)).status).toBe(
      "failed",
    );
    system.startAgent();
    // Back, and it has compared itself with Git.
    await system.until(
      ({ machines, configSources: [one] }) =>
        machines[0]!.online && one!.changes.length > 0,
      "the machine",
    );
    system.publish("wiki:3.0.0", "crashes");
    const second = await system.update("wiki", "3.0.0");
    const failed = await system.change("/api/apps/action", second);
    expect(failed.problem).toEndWith("Git has the version before again too.");
    expect(versionOf(await now("wiki"))).toBe("1.0.0");
    const file = `${machineId}/wiki/compose.yaml`;
    expect(await system.github.file(file)).toBe(
      app("wiki", "wiki:1.0.0")[file]!,
    );
  },
  60_000,
);

test("too many secrets at once are refused with a reason", async () => {
  await startWith(app("wiki", "wiki:1.0.0"));
  const answer = await system.post("/api/apps/settings", {
    ...{ id: `${machineId}/wiki`, files: [] },
    secrets: Array.from({ length: 20 }, (_, i) => ({
      ...{ name: `S${i}`, value: "x".repeat(32_000) },
    })),
  });
  expect(answer.status).toBe(413);
  expect(await answer.json()).toEqual({
    problem:
      "These secrets are too long to save at once. Save them one after the other.",
  });
  // The page also shows what the app needs from its machine.
  const used = await system.until((state) => {
    const load = state.loads?.find((one) => one.machineId === machineId);
    const wiki = load?.apps.find(({ id }) => id === `${machineId}/wiki`);
    return wiki?.cores !== undefined && load;
  }, "the use of memory");
  const { cores, threads, memory, apps } = used;
  expect(apps).toMatchObject([{ memoryBytes: 2e6 }]);
  expect(threads).toBeGreaterThan(0);
  expect(cores).toBeGreaterThanOrEqual(apps[0]!.cores!);
  expect(memory!.usedBytes).toBeLessThan(memory!.totalBytes);
  const past = await system.until(
    ({ pastLoads = [] }) =>
      pastLoads.find(({ processor }) => processor.length > 1),
    "the last minutes",
  );
  expect(past.machineId).toBe(machineId);
  expect(past.memory.at(-1)).toBeCloseTo(
    memory!.usedBytes / memory!.totalBytes,
    0,
  );
}, 40_000);

test("how busy a machine is comes with it, after a start of the den and a new connection", async () => {
  await startWith(app("wiki", "wiki:1.0.0"));
  /** How long somebody who has just opened the app sees the machine without its numbers. */
  async function gap(): Promise<number> {
    let seenAt = 0;
    await system.until(({ machines, loads }) => {
      const machine = machines.find(({ id }) => id === machineId);
      if (!machine?.online) return false;
      seenAt ||= performance.now();
      expect(machine.tellsLoad).toBe(true);
      return loads.some((one) => one.machineId === machineId && one.memory);
    }, "how busy the machine is");
    return performance.now() - seenAt;
  }
  // Later numbers are joined for five seconds, and these must not wait for that.
  expect(await gap()).toBeLessThan(3000);
  await system.stopDen();
  await system.startDen();
  expect(await gap()).toBeLessThan(3000);
  await system.killAgent();
  system.startAgent();
  expect(await gap()).toBeLessThan(3000);
}, 60_000);

test("a test that waits in vain says for what, and a busy disk isn't a reason", async () => {
  const files = { ...machine, ...app("wiki", "wiki:1.0.0") };
  const environment: Record<string, string> = {};
  system = await wholeSystem(files, { environment });
  // As on a computer whose disk still writes what was there before.
  writeFileSync(join(system.folder, "sync"), "#!/bin/sh\nsleep 60\n");
  chmodSync(join(system.folder, "sync"), 0o755);
  environment.PATH = `${system.folder}${delimiter}${process.env.PATH}`;
  await system.join();
  system.startAgent();
  await installAll();

  const goOn = system.holdDocker();
  const id = `${machineId}/wiki`;
  const change = await system.begin("/api/apps/action", {
    ...{ id, action: "restart" },
  });
  await system.until((state) => system.app("wiki")(state)?.isBusy, "the start");
  const { message } = await system
    .until(() => false, "a wonder", 100)
    .then(
      () => new Error("It came."),
      (error: Error) => error,
    );
  expect(message).toStartWith("Not in time: a wonder.");
  expect(message).toContain('held by ["wait"]');
  expect(message).toContain('"kind":"app-action"');
  expect(message).toContain("test-service.ts");
  goOn();
  expect((await system.endOf(change)).status).toBe("succeeded");
}, 40_000);
