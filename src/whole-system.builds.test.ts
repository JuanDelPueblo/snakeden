import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Project } from "./agent/apps/test-project.ts";
import type { AutomationLog } from "./features/automations/api.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

// With a Docker that is only pretended. The same with a real one, as root:
//
//   DOCKER_TEST=1 bun test src/whole-system.builds.test.ts
//
// DOCKER_SOCKET names another socket. Everything made there is called "buildtest".
const socket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const id = "buildtest";
const appId = `${machineId}/${id}`;
const jobId = `${appId}/build`;

function docker(...command: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["docker", ...command], {
    env: { ...process.env, DOCKER_HOST: `unix://${socket}` },
  });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
}

function removeAll() {
  const label = `label=com.docker.compose.project=${id}`;
  for (const [kind, ...more] of [
    ["container", "--all"],
    ["network"],
  ] as const) {
    const found = docker(kind, "ls", ...more, "--quiet", "--filter", label);
    if (found) docker(kind, "rm", "--force", ...found.split("\n"));
  }
  const images = docker("images", "--quiet", `local/${id}`);
  if (images) docker("image", "rm", "--force", ...images.split("\n"));
}

const compose = (tag: string) => `services:
  web:
    image: local/${id}:${tag} # Built here
    restart: unless-stopped
    volumes: ["\${APP_DATA}/db:/data"]
`;
const toml = (updates: "ask" | "auto") => `updates = "${updates}"

[[build]]
name = "Build it"
image = "local/${id}"
repo = "https://git.example.com/project"
ref = "newest tag"
`;

/** It ends at once when the code has a file for that, as after a mistake. */
const program = `echo version $VERSION starts
[ -e /crashes ] && exit 3
echo $VERSION >> /data/versions
trap 'exit 0' TERM
while true; do sleep 1 & wait; done`;
const dockerfile = (version: string) => `FROM scratch
COPY . /
ENV VERSION=${version} PATH=/bin
RUN ["/bin/busybox", "sh", "-c", "echo building ${version}; busybox test ! -e /var/run/docker.sock"]
ENTRYPOINT ["/bin/busybox", "sh", "/program"]
`;

for (const isReal of [false, true]) {
  const isWanted = !isReal || process.env.DOCKER_TEST === "1";
  describe.skipIf(!isWanted)(
    isReal ? "with a real Docker" : "with a pretended Docker",
    () => {
      const folder = mkdtempSync(join(tmpdir(), "project-"));
      let project: Project;
      let system: WholeSystem;

      const release = (version: string, more = {}) =>
        project.save(
          { Dockerfile: dockerfile(version), program, ...more },
          `v${version}`,
        );
      const appNow = async () => system.app(id)(await system.read())!;
      const imageIn = (state: Parameters<ReturnType<typeof system.app>>[0]) =>
        system.app(id)(state)?.services[0]?.image;

      beforeAll(async () => {
        project = new Project(join(folder, "project"));
        if (isReal) {
          removeAll();
          // It needs no other file, so nothing has to be downloaded for a build.
          const from = docker("create", "busybox:1.37.0-musl");
          mkdirSync(join(project.folder, "bin"));
          const busybox = join(project.folder, "bin/busybox");
          docker("cp", `${from}:/bin/busybox`, busybox);
          docker("rm", from);
          chmodSync(busybox, 0o755);
          for (const name of ["echo", "sleep"]) {
            copyFileSync(busybox, join(project.folder, "bin", name));
          }
        }
        release("1.0.0");
        system = await wholeSystem(
          {
            [`${machineId}/machine.toml`]: "",
            [`${appId}/compose.yaml`]: compose("v1.0.0"),
            [`${appId}/app.toml`]: toml("ask"),
          },
          {
            environment: {
              PROJECTS_AT: folder,
              ...(isReal && { REAL_DOCKER: socket }),
            },
            patienceMs: isReal ? 90_000 : 15_000,
          },
        );
        await system.join();
        system.startAgent();
      }, 120_000);
      afterAll(async () => {
        await system?.stop();
        rmSync(folder, { recursive: true, force: true });
        if (isReal) removeAll();
      });

      test("the machine builds what Git names", async () => {
        await system.until(system.app(id), "the app in Git");
        const { settingsInGit } = await appNow();
        const done = await system.change("/api/apps/action", {
          ...{ id: appId, action: "start" },
          otherChanges: settingsInGit?.otherChanges?.id,
        });
        expect(done).toMatchObject({ status: "succeeded" });
        expect(done.steps.map(({ title }) => title)).toContain(
          "Building v1.0.0",
        );
        const { automations } = await system.read();
        expect(automations).toMatchObject([
          {
            ...{ id: jobId, shortName: "Build it", canStop: true },
            waitsFor: { ref: "newest tag" },
          },
        ]);
      }, 120_000);

      test("a new tag is built, and then waits for a person", async () => {
        release("1.1.0");
        const body = await system.update(id, "v1.1.0");
        const log = await system.get<AutomationLog>(
          `/api/automations/log?id=${encodeURIComponent(jobId)}`,
        );
        const text = log.lines.map((line) => line.text).join("\n");
        expect(text).toContain("building 1.1.0");
        const { automations } = await system.read();
        expect(automations[0]!.builds).toMatchObject({ newest: "v1.1.0" });
        const { updates } = await appNow();
        expect(updates).toMatchObject([
          {
            changes: [{ service: "web", from: "v1.0.0", to: "v1.1.0" }],
            major: false,
          },
        ]);
        const before = await system.github.log();

        const done = await system.change("/api/apps/action", body);
        expect(done).toMatchObject({ status: "succeeded" });
        expect(await system.github.file(`${appId}/compose.yaml`)).toBe(
          compose("v1.1.0"),
        );
        const log2 = await system.github.log();
        expect(log2[0]).toBe("Update buildtest to v1.1.0");
        expect(log2.slice(1)).toEqual(before);
        const app = await appNow();
        expect(app).toMatchObject({ state: "running" });
        expect(app.services[0]!.image).toBe(`local/${id}:v1.1.0`);
        expect(app.updates ?? []).toEqual([]);
      }, 120_000);

      test.skipIf(!isReal)(
        "the builder has limits, and ends after its work",
        () => {
          const name = "name=buildx_buildkit_snakeden";
          const found = docker("ps", "--all", "--quiet", "--filter", name);
          const about = JSON.parse(docker("inspect", found))[0];
          const { Memory, CpuShares, Binds, NetworkMode } = about.HostConfig;
          expect(Memory).toBeGreaterThanOrEqual(1024 ** 3);
          expect(CpuShares).toBeLessThan(1024);
          expect(NetworkMode).toBe("bridge");
          // Nothing of the machine is in there, least of all the socket of Docker.
          expect(Binds ?? []).toEqual([]);
          expect(about.Mounts).toMatchObject([
            { Type: "volume", Destination: "/var/lib/buildkit" },
          ]);
          expect(about.State.Running).toBeFalse();
        },
      );

      test("undo works as with any other version", async () => {
        const { earlier, installed } = await appNow();
        const done = await system.change("/api/apps/undo", {
          ...{ id: appId, earlier: earlier![0]!.id, installed },
        });
        expect(done).toMatchObject({ status: "succeeded" });
        const before = await appNow();
        expect(before.services[0]!.image).toBe(`local/${id}:v1.0.0`);
        expect(before.updates ?? []).toEqual([]);
        // Git still has the newer one.
        const again = await system.applyAll();
        await system.change("/api/config/apply", again);
        expect(imageIn(await system.read())).toBe(`local/${id}:v1.1.0`);
      }, 120_000);

      test("an app that updates itself takes the next one, and goes back when it fails", async () => {
        await system.github.push("main", {
          [`${appId}/app.toml`]: toml("auto"),
        });
        await system.change("/api/config/apply", await system.applyAll());
        // The project takes a version back. Nobody wants an older one because of that.
        project.git("tag", "--delete", "v1.1.0");
        await system.change("/api/automations/run", { id: jobId });
        await Bun.sleep(600);
        expect(imageIn(await system.read())).toBe(`local/${id}:v1.1.0`);
        expect((await appNow()).updates ?? []).toEqual([]);

        release("1.2.0");
        await system.until(
          (state) =>
            imageIn(state) === `local/${id}:v1.2.0` &&
            system.app(id)(state)?.state === "running",
          "the version that comes by itself",
        );

        release("1.3.0", { crashes: "" });
        const failed = await system.until(
          ({ operations }) =>
            operations.find(
              ({ title, status }) =>
                title.endsWith("v1.3.0") && status === "failed",
            ),
          "the end of the version that crashes",
        );
        expect(failed.automatic).toBeTrue();
        expect(failed.problem).toContain(
          "Git has the version before again too.",
        );
        expect(await system.github.file(`${appId}/compose.yaml`)).toBe(
          compose("v1.2.0"),
        );
        const app = await system.until((state) => {
          const one = system.app(id)(state);
          return one?.state === "running" && one.updates?.length === 1 && one;
        }, "the app from before");
        expect(app.services[0]!.image).toBe(`local/${id}:v1.2.0`);
        expect(app.updates).toMatchObject([
          { failedBefore: true, changes: [{ to: "v1.3.0" }] },
        ]);
      }, 180_000);

      test("a build that fails is an automation that failed", async () => {
        project.save(
          {
            Dockerfile: "FROM scratch\nCOPY nothing /\n",
            broken: "",
            crashes: undefined,
          },
          "v1.4.0",
        );
        const last = await system.until(
          ({ automations: [one] }) =>
            one?.lastRun && !one.lastRun.succeeded && one.lastRun,
          "the build that fails",
        );
        expect(last.problem).toMatch(/fail/);
        expect(last.startedAt).toBeString();
        // The next look asks for nothing again.
        const { operations, automations } = await system.read();
        expect(operations.length).toBeGreaterThan(0);
        await Bun.sleep(600);
        const now = await system.read();
        expect(now.automations[0]!.lastRun).toEqual(automations[0]!.lastRun);
      }, 120_000);

      test("somebody can start a build and stop it", async () => {
        project.save(
          {
            Dockerfile: `${dockerfile("1.5.0")}RUN ["/bin/busybox", "sleep", "600"]\n`,
            broken: undefined,
            endless: "",
          },
          "v1.5.0",
        );
        await system.until(
          ({ automations: [one] }) => one?.running,
          "the build",
        );
        const stopped = await system.post("/api/automations/stop", {
          id: jobId,
        });
        expect(stopped.status).toBe(204);
        const { lastRun } = await system.until(
          ({ automations: [one] }) => one && !one.running && one,
          "the end of the build",
        );
        expect(lastRun).toMatchObject({ succeeded: false, stopped: true });
        const id = await system.begin("/api/automations/run", { id: jobId });
        await system.until(
          ({ automations: [one] }) => one?.running,
          "the build that somebody has begun",
        );
        await system.post("/api/automations/stop", { id: jobId });
        expect(await system.endOf(id)).toMatchObject({ status: "stopped" });
      }, 120_000);
    },
  );

  describe.skipIf(!isWanted)(
    `an image from a folder of the app, ${isReal ? "with a real Docker" : "with a pretended Docker"}`,
    () => {
      const recipe = (version: string) => ({
        [`${appId}/image/Containerfile`]: `FROM scratch
COPY . /
ENV PATH=/bin
RUN ["/bin/busybox", "sh", "-c", "echo building ${version}; busybox mkdir -p /var/log; busybox date > /var/log/dpkg.log"]
USER 1000
ENTRYPOINT ["/bin/busybox", "sh", "/parts/program"]
`,
        [`${appId}/image/parts/program`]: program.replaceAll(
          "$VERSION",
          version,
        ),
      });
      const settings = (updates: "ask" | "auto") => `updates = "${updates}"
${isReal ? 'owner = "1000:1000" # Only root can give files to somebody\n' : ""}
[[build]]
name = "Build it"
image = "local/${id}"
folder = "image"
memory = "512MiB"
`;
      let system: WholeSystem;
      const runs = async () =>
        system
          .app(id)(await system.read())!
          .services[0]!.image.split(":")[1]!;
      const inGit = () => system.github.file(`${appId}/compose.yaml`);
      /** Waits until Git names what runs, and answers with its version. */
      const written = async () => {
        for (let i = 0; i < 400; i++) {
          const tag = await runs();
          if (tag !== "0" && (await inGit()) === compose(tag)) return tag;
          await Bun.sleep(50);
        }
        throw new Error("Git doesn't have the version that runs.");
      };
      const build = () => system.change("/api/automations/run", { id: jobId });
      const log = async () =>
        (
          await system.get<AutomationLog>(
            `/api/automations/log?id=${encodeURIComponent(jobId)}`,
          )
        ).lines
          .map((line) => line.text)
          .join("\n");

      beforeAll(async () => {
        if (isReal) removeAll();
        system = await wholeSystem(
          { [`${machineId}/machine.toml`]: "" },
          {
            environment: isReal ? { REAL_DOCKER: socket } : {},
            patienceMs: isReal ? 90_000 : 15_000,
          },
        );
        if (isReal) {
          const bin = join(system.repoFolder(), appId, "image/bin");
          mkdirSync(bin, { recursive: true });
          const from = docker("create", "busybox:1.37.0-musl");
          docker("cp", `${from}:/bin/busybox`, join(bin, "busybox"));
          docker("rm", from);
          chmodSync(join(bin, "busybox"), 0o755);
          for (const name of ["echo", "sleep"]) {
            copyFileSync(join(bin, "busybox"), join(bin, name));
          }
        }
        await system.github.push("main", {
          [`${appId}/compose.yaml`]: compose("0"),
          [`${appId}/app.toml`]: settings("ask"),
          ...recipe("one"),
        });
        await system.join();
        // As its service has it. The app doesn't run as root, and yet has to read what is in its image.
        const before = process.umask(0o077);
        system.startAgent();
        process.umask(before);
      }, 120_000);
      afterAll(async () => {
        await system?.stop();
        if (isReal) removeAll();
      });

      test("the first image gets a version, and Git hears of it without a click", async () => {
        await system.until(system.app(id), "the app in Git");
        const { settingsInGit } = system.app(id)(await system.read())!;
        const done = await system.change("/api/apps/action", {
          ...{ id: appId, action: "start" },
          otherChanges: settingsInGit?.otherChanges?.id,
        });
        expect(done).toMatchObject({ status: "succeeded" });
        const tag = await written();
        expect(tag).toMatch(/^\d{8}\.1$/);
        expect(done.steps.map(({ title }) => title)).toContain(
          `Building ${tag}`,
        );
        const [newest] = await system.github.log();
        expect(newest).toBe(
          `Use the image of Buildtest that was built again: ${tag}`,
        );
        const state = await system.read();
        expect(state.automations).toMatchObject([
          {
            ...{ id: jobId, shortName: "Build it" },
            builds: { newest: tag, folder: "image" },
          },
        ]);
        expect(state.configSources[0]!.changes).toEqual([]);
        expect(system.app(id)(state)!.updates ?? []).toEqual([]);
      }, 120_000);

      test("the same files bring no update, and others do", async () => {
        const tag = await runs();
        expect(await build()).toMatchObject({ status: "succeeded" });
        expect(await log()).toContain(
          `Nothing in the image is new, so ${tag} stays.`,
        );
        const before = system.app(id)(await system.read())!;
        expect(before.updates ?? []).toEqual([]);

        await system.github.push("main", recipe("two"));
        await system.post("/api/config/check", { id: `agent:${machineId}` });
        // Nobody has to run it, and only the image comes as something new.
        const { updates, otherChanges } = await system.until((state) => {
          const one = system.app(id)(state);
          return one?.updates?.length === 1 && one;
        }, "the version of the new files");
        expect(otherChanges).toBeUndefined();
        const next = updates![0]!.changes[0]!.to;
        expect(updates![0]).toMatchObject({
          ...{ major: false, changes: [{ service: "web", from: tag }] },
        });
        expect(await log()).toContain("/parts/program is different");
        const done = await system.change(
          "/api/apps/action",
          await system.update(id, next),
        );
        expect(done).toMatchObject({ status: "succeeded" });
        expect(await runs()).toBe(next);
        expect(await inGit()).toBe(compose(next));

        const { earlier, installed } = system.app(id)(await system.read())!;
        const back = await system.change("/api/apps/undo", {
          ...{ id: appId, earlier: earlier![0]!.id, installed },
        });
        expect(back).toMatchObject({ status: "succeeded" });
        expect(await runs()).toBe(tag);
        // Git still has the newer one.
        await system.change("/api/config/apply", await system.applyAll());
        expect(await runs()).toBe(next);
      }, 240_000);

      test("an app that updates itself takes a new image without a click", async () => {
        await system.github.push("main", {
          [`${appId}/app.toml`]: settings("auto"),
        });
        await system.change("/api/config/apply", await system.applyAll());
        const before = await runs();
        await system.github.push("main", recipe("three"));
        await system.post("/api/config/check", { id: `agent:${machineId}` });
        await system.until((state) => {
          const image = system.app(id)(state)?.services[0]?.image;
          return image !== `local/${id}:${before}`;
        }, "the version that comes by itself");
        await written();
      }, 240_000);

      test("somebody can stop the build that a deploy needs, and a repaired folder makes another image", async () => {
        const plain = "busybox:1.37.0-musl";
        const push = async (files: Record<string, string>) => {
          const commit = await system.github.push("main", files);
          await system.post("/api/config/check", { id: `agent:${machineId}` });
          await system.until(
            ({ configSources: [one] }) => one?.commit?.id === commit,
            "the commit",
          );
        };
        const apply = async (files: Record<string, string>) => {
          await push(files);
          return await system.change(
            "/api/config/apply",
            await system.applyAll(),
          );
        };
        /** The pretended Docker looks for these files. */
        const drop = (name: string) =>
          rmSync(join(system.repoFolder(), appId, "image", name), {
            force: true,
          });
        const old = `services:
  web:
    image: ${plain}
    restart: unless-stopped
    command: [sleep, "600"]
`;
        const imageNow = async () =>
          system.app(id)(await system.read())!.services[0]!.image;
        await apply({
          [`${appId}/compose.yaml`]: old,
          [`${appId}/app.toml`]: "",
        });
        expect(await imageNow()).toBe(plain);

        const containerfile = `${appId}/image/Containerfile`;
        const own = {
          [`${appId}/compose.yaml`]: compose("0"),
          [`${appId}/app.toml`]: settings("ask"),
        };
        const { [containerfile]: good } = recipe("four");
        const slow = good!.replace(
          "USER 1000",
          'RUN ["/bin/busybox", "sleep", "600"]\nUSER 1000',
        );
        await push({
          ...{ ...own, ...recipe("four"), [containerfile]: slow },
          ...(!isReal && { [`${appId}/image/endless`]: "" }),
        });
        const request = await system.applyAll();
        const changing = await system.begin("/api/config/apply", request);
        await system.until(
          ({ automations }) =>
            automations.some(({ id, running }) => id === jobId && running),
          "the build that the deploy needs",
        );
        const at = performance.now();
        await system.post("/api/automations/stop", { id: jobId });
        const ended = await system.endOf(changing);
        expect(ended.problem).toContain("Somebody stopped the build.");
        expect(performance.now() - at).toBeLessThan(12_000);
        expect(await imageNow()).toBe(plain);

        // Its image is built, and the app doesn't run with it.
        const broken = good!.replace("/parts/program", "/parts/nothing");
        drop("endless");
        const failed = await apply({
          ...{ [containerfile]: broken },
          ...(!isReal && { [`${appId}/image/crashes`]: "" }),
        });
        expect(failed.status).not.toBe("succeeded");
        expect(await imageNow()).toBe(plain);
        drop("crashes");
        await apply({ [containerfile]: good! });
        expect(await imageNow()).toStartWith(`local/${id}:`);
        await written();
      }, 240_000);

      test.skipIf(!isReal)(
        "an image that is gone comes back as a new one, and Git hears of that too",
        async () => {
          const before = await runs();
          const label = `label=com.docker.compose.project=${id}`;
          docker("rm", "--force", docker("ps", "-aq", "--filter", label));
          const images = docker("images", "--quiet", `local/${id}`);
          docker("image", "rm", "--force", ...new Set(images.split("\n")));
          await system.until(
            (state) => system.app(id)(state)?.state === "stopped",
            "the app without containers",
          );
          const done = await system.change("/api/apps/action", {
            ...{ id: appId, action: "start" },
          });
          expect(done).toMatchObject({ status: "succeeded" });
          const tag = await written();
          expect(tag).not.toBe(before);
        },
        240_000,
      );
    },
  );
}
