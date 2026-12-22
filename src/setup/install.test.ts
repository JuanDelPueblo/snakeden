import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answersFit, peripheryProblem, renovateFiles } from "./install.ts";
import { traefikFile } from "./layout.ts";
import type { JoinAnswers, NewAnswers, Setup } from "./types.ts";

let folder = "";
const path = "cloud-server/traefik/compose.yaml";

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "snakeden-install-"));
  await mkdir(join(folder, "repo/cloud-server/traefik"), { recursive: true });
});
afterAll(() => rm(folder, { recursive: true, force: true }));

const setupFor = (answers: Partial<NewAnswers>) =>
  ({
    folder,
    timezone: "UTC",
    answers: {
      domain: "example.com",
      listen: "everyone",
      certificates: {},
      versions: {},
      ...answers,
    },
  }) as Setup;

const fit = async (
  answers: Partial<NewAnswers>,
  file: string,
  news: string[] = [],
) => {
  await Bun.write(join(folder, "repo", path), file);
  const repo = {
    id: "repo",
    title: "",
    needed: async () => news,
    apply: async () => {},
  };
  return answersFit(setupFor(answers), path, repo).needed();
};

test("an answer that differs from the config repo is refused", async () => {
  const file = traefikFile(setupFor({}));
  expect(await fit({}, file)).toEqual([]);
  await expect(fit({ domain: "example.org" }, file)).rejects.toThrow(
    "is for example.com, and SNAKEDEN_DOMAIN is example.org",
  );
  const onlyTailscale = traefikFile(setupFor({}), "100.64.0.7");
  await expect(fit({}, onlyTailscale)).rejects.toThrow("only at 100.64.0.7");
});

test("nothing is refused before the newest files are there", async () => {
  const file = traefikFile(setupFor({}));
  const planned = await fit({ domain: "example.org" }, file, ["Get them"]);
  expect(planned).toHaveLength(1);
});

test("a Traefik that was taken over can be set up in any way", async () => {
  expect(await fit({}, 'ports: ["192.0.2.7:443:443"]')).toEqual([]);
});

test("Renovate's settings are found wherever they can be", () => {
  for (const file of [
    "renovate.json",
    "renovate.json5",
    ".github/renovate.json5",
    ".renovaterc",
    ".renovaterc.json",
  ]) {
    expect(renovateFiles.test(file)).toBe(true);
  }
  expect(renovateFiles.test("cloud-server/renovate/compose.yaml")).toBe(false);
});

test("the last thing that Periphery says about Komodo counts", async () => {
  const problemIn = (...lines: string[]) =>
    peripheryProblem({
      host: {
        run: async () => ({ code: 0, out: lines.join("\n"), error: "" }),
      },
    } as unknown as Setup<JoinAnswers>);
  const failed = "WARN Failed to login | the key isn't right";
  const connected = "INFO Logged in to Komodo Core example.com websocket";
  await expect(problemIn(failed)).resolves.toBe(failed);
  await expect(problemIn(failed, connected)).resolves.toBeUndefined();
  await expect(problemIn(connected, failed)).resolves.toBe(failed);
  await expect(
    problemIn(connected, "WARN Failed to resolve host public ip"),
  ).resolves.toBeUndefined();
});
