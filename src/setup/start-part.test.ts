import { afterEach, beforeEach, expect, test } from "bun:test";
import { exists, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { appliedFile, updateMarker, withLock } from "./compose.ts";
import { container, fakeDocker } from "./fake-docker.ts";
import { startPart } from "./install.ts";
import { checkTakeover } from "./takeover.ts";
import type { Host, NewAnswers, Setup } from "./types.ts";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "start-part-"));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

const file = "attic/komodo/compose.yaml";
const compose = (version: string) =>
  `name: komodo\nservices:\n  periphery:\n    image: ghcr.io/moghtech/komodo-periphery:${version}\n`;
const periphery = (running = true) =>
  container("komodo-periphery-1", {
    image: "ghcr.io/moghtech/komodo-periphery:2.3.4",
    running,
  });
const applied = () => Bun.file(appliedFile(folder, "komodo")).text();

async function write(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, text);
}

/** The update to 2.4.0 was interrupted while it copied the data, and Docker started 2.3.4 again. */
async function interrupted() {
  const backup = join(folder, "backups/komodo/now");
  await write(appliedFile(folder, "komodo"), compose("2.3.4"));
  await write(join(backup, "compose.yaml"), compose("2.3.4"));
  await write(join(backup, "next.yaml"), compose("2.4.0"));
  await write(
    updateMarker(folder, "komodo"),
    JSON.stringify({
      phase: "copying",
      backup,
      project: "komodo",
      image: "sha256:periphery",
      sources: [],
      from: "2.3.4",
      to: "2.4.0",
      expected: {
        services: ["periphery"],
        ports: [],
        key: false,
        servers: [],
        login: true,
      },
    }),
  );
}

/** The config repo has 2.4.0. `started` gets every file that Compose starts. */
async function stepWith(containers = [periphery()]) {
  await write(join(folder, "repo", file), compose("2.4.0"));
  const docker = fakeDocker(containers);
  const started: string[] = [];
  const host: Host = {
    async run(command, options) {
      if (command[1] === "logs") {
        const out =
          "INFO Logged in to Komodo Core komodo.example.com websocket";
        return { code: 0, out, error: "" };
      }
      if (command[1] !== "compose") return docker.run(command, options);
      const text = await Bun.file(
        command[command.indexOf("--file") + 1]!,
      ).text();
      if (command.includes("up")) started.push(text);
      return { code: 0, out: JSON.stringify(parse(text)), error: "" };
    },
  };
  const setup: Setup = {
    answers: {} as NewAnswers,
    folder,
    host,
    timezone: "Etc/UTC",
    version: "",
    say: () => {},
  };
  return {
    host,
    started,
    step: startPart(setup, "komodo", file, "Start Komodo"),
  };
}

test("a normal run repairs an interrupted update and doesn't start the new version", async () => {
  await interrupted();
  const { step, started } = await stepWith();
  expect(await step.needed()).toEqual([
    "Finish the interrupted update of Komodo",
  ]);
  await step.apply();
  expect(started).toEqual([]);
  expect(await exists(updateMarker(folder, "komodo"))).toBe(false);
  expect(await applied()).toBe(compose("2.3.4"));
  expect(await step.needed()).toEqual([]);
});

test("a stopped part starts with the images that it had", async () => {
  const { step, started } = await stepWith([periphery(false)]);
  await step.apply();
  expect(started).toEqual([compose("2.3.4")]);
  expect(await applied()).toBe(compose("2.3.4"));
});

test("a part keeps its images also when only its data is left", async () => {
  await write(appliedFile(folder, "komodo"), compose("2.3.4"));
  const { step, started } = await stepWith([]);
  await step.apply();
  expect(started).toEqual([compose("2.3.4")]);
});

test("a new part gets the images in the config repo", async () => {
  const { step, started } = await stepWith([]);
  await step.apply();
  expect(started).toEqual([compose("2.4.0")]);
});

test("remembers what runs when an earlier run was stopped before that", async () => {
  const { step, started } = await stepWith();
  expect(await step.needed()).toEqual([
    "Remember what Komodo was started with",
  ]);
  await step.apply();
  expect(started).toEqual([]);
  expect(await applied()).toBe(compose("2.3.4"));
  expect(await step.needed()).toEqual([]);
});

test("a part with an interrupted update can't be taken over", async () => {
  await interrupted();
  const { host } = await stepWith();
  const existing = {
    part: "komodo" as const,
    project: "komodo",
    ours: false,
    files: ["/opt/komodo/compose.yaml"],
    workingFolder: "/opt/komodo",
    services: [],
  };
  const target = { host, folder, path: join(folder, "repo", file) };
  expect(await checkTakeover(existing, target)).toEqual({
    why: expect.stringContaining("an update of it was interrupted"),
  });
});

test("Traefik and Komodo in one Compose project can't be taken over", async () => {
  const { host } = await stepWith([
    container("home-traefik-1", { image: "traefik:v3.7" }),
    container("home-core-1", { image: "ghcr.io/moghtech/komodo-core:2.3.4" }),
  ]);
  const existing = {
    part: "traefik" as const,
    project: "home",
    ours: false,
    files: ["/opt/home/compose.yaml"],
    workingFolder: "/opt/home",
    services: [],
  };
  const target = { host, folder, path: join(folder, "repo", file) };
  expect(await checkTakeover(existing, target)).toEqual({
    why: expect.stringContaining("in the same Compose project"),
  });
});

test("doesn't start a part while an update copies its data", async () => {
  const { step, started } = await stepWith([periphery(false)]);
  await withLock(folder, async () => {
    await expect(step.apply()).rejects.toThrow("update is running");
  });
  expect(started).toEqual([]);
  await step.apply();
  expect(started).toHaveLength(1);
});

test("goes on right after setup was stopped", async () => {
  const { step, started } = await stepWith([periphery(false)]);
  await write(
    join(folder, "update.lock"),
    "a run that nobody touches any more",
  );
  await step.apply();
  expect(started).toHaveLength(1);
}, 20_000);
