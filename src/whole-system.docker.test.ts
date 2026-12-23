import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AutomationLog } from "./features/automations/api.ts";
import type { SavedAutomation } from "./features/automations/edit-api.ts";
import {
  type Files,
  machineId,
  versionOf,
  wholeSystem,
  type WholeSystem,
} from "./whole-system.ts";

// The same with a real Docker and real secrets, as root:
//
//   DOCKER_TEST=1 bun test src/whole-system.docker.test.ts
//
// It needs sops. DOCKER_SOCKET names another socket, and DOCKER_BASE an image with a shell that is there.
// Everything made in Docker is called "linktest", except for the network "proxy".
const isWanted = process.env.DOCKER_TEST === "1";
const socket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const base = process.env.DOCKER_BASE ?? "busybox:1.37.0";
const app = "linktest";
const appId = `${machineId}/${app}`;
const image = (version: string) => `${app}/wiki:${version}`;

const program = `v=$(cat /version)
echo "wiki $v starts"
case $v in *9) exit 3 ;; esac
echo $v >> /data/versions
echo "$PASSWORD" > /data/password
trap 'exit 0' TERM
while true; do echo "wiki $v works"; sleep 1 & wait; done`;

function docker(command: string[], input?: string): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["docker", ...command], {
    env: { ...process.env, DOCKER_HOST: `unix://${socket}` },
    ...(input !== undefined && { stdin: Buffer.from(input) }),
  });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
}

function build(version: string) {
  docker(
    ["build", "--quiet", "--tag", image(version), "-"],
    `FROM ${base}\nRUN echo ${version} > /version\nENTRYPOINT ["sh", "-c", ${JSON.stringify(program)}]\n`,
  );
}

const wiki = (version: string): Files => ({
  [`${appId}/compose.yaml`]: `services:
  web:
    image: ${image(version)}
    restart: unless-stopped
    environment:
      PASSWORD: \${PASSWORD}
    volumes: ["\${APP_DATA}/db:/data"]
    healthcheck: { test: "test -s /data/versions", interval: 1s, start_period: 5s }
  clean:
    image: ${image("1.0.0")}
    entrypoint: [sh, -c, "echo cleaned up"]
    profiles: ["job"]
`,
});

/** Installed from a pasted file. */
const pasted = `${app}-pasted`;

function removeAll() {
  for (const [project, kind] of [app, pasted].flatMap((one) => [
    [one, "container"] as const,
    [one, "network"] as const,
  ])) {
    const label = `label=com.docker.compose.project=${project}`;
    const all = kind === "container" ? ["--all"] : [];
    const ids = docker([kind, "ls", ...all, "--quiet", "--filter", label]);
    const force = kind === "container" ? ["--force"] : [];
    if (ids) docker([kind, "rm", ...force, ...ids.split("\n")]);
  }
}

describe.skipIf(!isWanted)("the whole system with a real Docker", () => {
  let system: WholeSystem;
  beforeAll(async () => {
    removeAll();
    for (const version of ["1.0.0", "1.1.0", "1.1.9"]) build(version);
    system = await wholeSystem(
      {
        [`${machineId}/machine.toml`]: "",
        ...wiki("1.0.0"),
        [`${appId}/app.toml`]:
          '[[job]]\nname = "Clean up"\nservice = "clean"\n',
      },
      { environment: { REAL_DOCKER: socket }, patienceMs: 60_000 },
    );
  }, 60_000);
  afterAll(async () => {
    await system?.stop();
    removeAll();
  });

  const data = (name: string) => {
    const path = join(system.agentFolder, "apps", app, "db", name);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };
  const appNow = async () => system.app(app)(await system.read());

  test("joins, gets a secret and runs the first version", async () => {
    await system.join();
    system.startAgent();
    const before = await system.until(system.app(app), "the app in Git");
    // Nothing gives it a password yet, so the checks refuse it.
    expect(before.actions).toEqual([]);
    // Git has to know the key of the machine before anybody can give it a secret.
    const { publicKey } = await system.until(
      ({ machines }) => machines[0]!.missingKey,
      "the key that Git doesn't have",
    );
    const known = await system.post("/api/machines/save-key", {
      ...{ id: machineId, publicKey },
    });
    expect(known.status).toBe(204);
    await system.until(
      ({ machines }) => !machines[0]!.missingKey,
      "the key in Git",
    );
    const value = "  a $HOME, 'quoted' \"password\"";
    const saved = await system.change("/api/apps/settings", {
      ...{ id: appId, files: [], secrets: [{ name: "PASSWORD", value }] },
      otherChanges: before.settingsInGit?.otherChanges?.id,
    });
    expect(saved).toMatchObject({ status: "succeeded" });
    expect(await system.github.file(`${appId}/secrets.env`)).toStartWith(
      "PASSWORD=ENC[",
    );
    await system.until(
      (state) => system.app(app)(state)?.state === "running",
      "the first version",
    );
    expect(data("password")).toBe(`${value}\n`);
    expect(system.agentLog()).not.toContain("quoted");
  }, 120_000);

  test("updates, follows the logs, and runs an automation", async () => {
    await system.github.propose(1, { files: wiki("1.1.0") });
    const ready = await system.until(
      (state) =>
        system
          .app(app)(state)
          ?.updates?.find(({ problem }) => !problem),
      "the new version",
    );
    const { id, commit } = ready;
    expect(
      await system.change("/api/apps/action", {
        ...{ id: appId, action: "update", update: { id, commit } },
      }),
    ).toMatchObject({ status: "succeeded" });
    expect(versionOf(await appNow())).toBe("1.1.0");
    expect(data("versions")).toBe("1.0.0\n1.1.0\n");
    const lines = await system.logs(appId);
    expect(lines[0]!.text).toBe("wiki 1.1.0 starts");

    const [automation] = (await system.read()).automations;
    expect(
      await system.change("/api/automations/run", { id: automation!.id }),
    ).toMatchObject({ status: "succeeded" });
  }, 120_000);

  test("runs a new command in the app, ends all of it, and never restarts the app", async () => {
    const container = () =>
      docker([
        ...["container", "ls", "--quiet", "--no-trunc", "--filter"],
        `label=com.docker.compose.project=${app}`,
      ]);
    const before = container();
    const id = `${appId}/run.look`;
    const save = async (command: string, seen?: string) => {
      const response = await system.post("/api/automations/save", {
        ...(seen ? { id, seen } : { app: appId }),
        ...{ name: "Look", when: { by: "hand" } },
        work: { kind: "command", part: "web", user: "daemon", command },
      });
      const answer = (await response.json()) as SavedAutomation;
      expect(response.status).toBe(200);
      expect(await system.endOf(answer.id)).toMatchObject({
        status: "succeeded",
      });
      return answer.seen;
    };
    const log = async () => {
      const path = `/api/automations/log?id=${id}`;
      const { lines } = await system.get<AutomationLog>(path);
      return lines.map(({ text }) => text);
    };
    const processes = () => docker(["container", "top", before]);
    const run = () => system.change("/api/automations/run", { id });
    // What it leaves running is a part of the app from then on.
    let seen = await save(
      `whoami; printf '%s\\n' "$PASSWORD" | wc -l; sleep 9871 >/dev/null 2>&1 & exit 0`,
    );
    expect(await run()).toMatchObject({ status: "succeeded" });
    expect((await log()).map((text) => text.trim())).toEqual(["daemon", "1"]);
    seen = await save("exit 3", seen);
    expect(await run()).toMatchObject({
      ...{ status: "failed", problem: "Exit code 3. The log says more." },
    });

    // Its environment is empty, its parents are gone, and it doesn't listen.
    const stubborn = `env -i sh -c 'trap "" TERM; sleep 9872; sleep 9872'`;
    seen = await save(
      `(${stubborn} >/dev/null 2>&1 &); env -i sleep 9873 & echo waits; sleep 9874`,
      seen,
    );
    const begin = async () => {
      const operation = await system.begin("/api/automations/run", { id });
      while (!(await log()).includes("waits")) await Bun.sleep(100);
      while (!processes().includes("sleep 9872")) await Bun.sleep(100);
      return operation;
    };
    const stopped = await begin();
    await system.post("/api/automations/stop", { id });
    expect(await system.endOf(stopped)).toMatchObject({ status: "stopped" });
    expect(processes()).not.toMatch(/sleep 987[234]/);
    expect(processes()).toContain("sleep 9871");

    // The same for a run whose agent is gone.
    const lost = await begin();
    await system.killAgent();
    expect(processes()).toContain("sleep 9874");
    system.startAgent();
    expect(await system.endOf(lost)).toMatchObject({ status: "failed" });
    while (/sleep 987[234]/.test(processes())) await Bun.sleep(100);
    expect(processes()).toContain("sleep 9871");
    await system.until(
      ({ automations }) =>
        automations.some((one) => one.id === id && !one.running),
      "the automation after the restart",
    );
    await system.change("/api/automations/remove", { id });
    expect(container()).toBe(before);
  }, 120_000);

  test("takes a version back that ends again and again", async () => {
    await system.github.propose(2, { files: wiki("1.1.9") });
    const ready = await system.until(
      (state) =>
        system
          .app(app)(state)
          ?.updates?.find(({ problem }) => !problem),
      "the new version",
    );
    const { id, commit } = ready;
    const failed = await system.change("/api/apps/action", {
      ...{ id: appId, action: "update", update: { id, commit } },
    });
    expect(failed.status).toBe("failed");
    expect(failed.problem).toContain("exit code 3");
    expect(failed.problem).toEndWith("Git has the version before again too.");
    await system.until(
      (state) => versionOf(system.app(app)(state)) === "1.1.0",
      "the version before",
    );
    expect(docker(["ps", "--filter", `name=${app}-web`, "--quiet"])).not.toBe(
      "",
    );
    expect(await system.github.file(`${appId}/compose.yaml`)).toBe(
      wiki("1.1.0")[`${appId}/compose.yaml`]!,
    );
  }, 180_000);

  test("goes back with the data, and is removed", async () => {
    const now = await appNow();
    const [, first] = now!.earlier!.map(({ id }) => id);
    const earlier = first ?? now!.earlier![0]!.id;
    expect(
      await system.change("/api/apps/undo", {
        ...{ id: appId, earlier, installed: now!.installed },
      }),
    ).toMatchObject({ status: "succeeded" });
    expect(versionOf(await appNow())).toBe("1.0.0");
    // It starts once more, with the data from that time.
    expect(data("versions")).toBe("1.0.0\n1.0.0\n");
    const { installed } = (await appNow())!;
    expect(
      await system.change("/api/apps/remove", {
        ...{ id: appId, installed, keepData: false, fromGit: false },
      }),
    ).toMatchObject({ status: "succeeded" });
    expect(data("versions")).toBeUndefined();
    expect(docker(["ps", "--all", "--filter", `name=${app}-`, "--quiet"])).toBe(
      "",
    );
  }, 120_000);

  const install = async (version: string) => {
    // The agent has removed it together with the last app that used it.
    build(version);
    const wanted = {
      ...{ machine: machineId, name: "Linktest pasted", answers: {} },
      updatesItself: false,
      compose: `services:
  web:
    image: ${image(version)}
    environment: { PASSWORD: "it's $$5" }
    volumes: ["data:/data"]
volumes: { data: }
`,
    };
    const plan = await system.post("/api/install/plan", wanted);
    const { id } = (await plan.json()) as { id: string };
    return await system.change("/api/install/start", { ...wanted, plan: id });
  };

  test("installs a pasted file, and leaves nothing of one that doesn't work", async () => {
    const failed = await install("1.1.9");
    expect(failed.status).toBe("failed");
    expect(failed.problem).toEndWith("is left on the machine or in Git.");
    const containers = ["ps", "--all", "--filter", `name=${pasted}-`, "-q"];
    expect(docker(containers)).toBe("");
    const folder = join(system.agentFolder, "apps", pasted);
    expect(existsSync(folder)).toBeFalse();

    expect(await install("1.0.0")).toMatchObject({ status: "succeeded" });
    const file = (name: string) =>
      readFileSync(join(folder, "data", name), "utf8");
    expect(file("versions")).toBe("1.0.0\n");
    expect(file("password")).toBe("it's $5\n");
    expect(docker(["volume", "ls", "--quiet"])).not.toContain(pasted);

    const { installed } = system.app(pasted)(await system.read())!;
    await system.change("/api/apps/remove", {
      ...{ id: `${machineId}/${pasted}`, installed, keepData: false },
      fromGit: true,
    });
    expect(docker(containers)).toBe("");
  }, 120_000);
});
