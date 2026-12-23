import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Release, SignedRelease } from "./protocol.ts";
import {
  programBefore,
  type UpdateOptions,
  updateProgram,
  watchTrial,
} from "./release.ts";
import { newKeyPair, releaseText, signText } from "./seal.ts";

const releaseKeys = newKeyPair();
const sha256 = (content: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(content).digest("hex");
const sign = (release: Release, keys = releaseKeys): SignedRelease => ({
  release,
  signature: signText(keys.privateKey, keys.publicKey, releaseText(release)),
});

let folder: string;
let program: Buffer;
let packed: Uint8Array<ArrayBuffer>;
let offered: Uint8Array<ArrayBuffer> | undefined;
let downloads: string[];
let server: Bun.Server<undefined>;

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "helper-release-"));
  const source = join(folder, "tiny.ts");
  writeFileSync(source, 'console.log("snakeden-helper 2 x64");');
  const built = await Bun.build({
    entrypoints: [source],
    compile: { outfile: join(folder, "tiny") },
  });
  expect(built.success).toBe(true);
  program = readFileSync(join(folder, "tiny"));
  packed = gzipSync(program, { level: 1 });
  server = Bun.serve({
    port: 0,
    fetch(request) {
      downloads.push(new URL(request.url).pathname);
      return offered
        ? new Response(offered)
        : new Response("Not found", { status: 404 });
    },
  });
}, 30_000);
afterAll(async () => {
  await server.stop(true);
  rmSync(folder, { recursive: true });
});

let path: string;
let connects: boolean;
let events: string[];
let options: UpdateOptions;
let quiet: { mockRestore(): void };
beforeEach(() => {
  quiet = spyOn(console, "error").mockImplementation(() => {});
  mkdirSync(join(folder, "bin"));
  path = join(folder, "bin", "snakeden-helper");
  writeFileSync(path, "old program");
  offered = packed;
  downloads = [];
  connects = true;
  events = [];
  options = {
    path,
    addresses: [`http://localhost:${server.port}`],
    releaseKey: releaseKeys.publicKey,
    version: 1,
    architecture: "x64",
    trial: {
      begin: async () => {
        // The program that brings the old one back must be there before the change.
        expect(readFileSync(programBefore(path), "utf8")).toBe("old program");
        expect(readFileSync(path, "utf8")).toBe("old program");
        events.push("begin");
      },
      restartService: async () => void events.push("restart"),
      end: () =>
        watchTrial({
          path,
          hasConnected: async () => connects,
          restartService: async () => void events.push("restart"),
          waitMs: 30,
          everyMs: 5,
        }),
    },
  };
});
afterEach(() => {
  quiet.mockRestore();
  rmSync(join(folder, "bin"), { recursive: true });
});

const good = (): Release => ({
  version: 2,
  architecture: "x64",
  sha256: sha256(program),
});
const isOld = () => readFileSync(path, "utf8") === "old program";

test("replaces the program and keeps the old one", async () => {
  const steps: string[] = [];
  await updateProgram(sign(good()), options, (step) => steps.push(step));
  expect(sha256(readFileSync(path))).toBe(sha256(program));
  expect(statSync(path).mode & 0o777).toBe(0o700);
  expect(readFileSync(programBefore(path), "utf8")).toBe("old program");
  expect(downloads).toEqual(["/helper/program/x64.gz"]);
  expect(events).toEqual(["begin", "restart"]);
  expect(steps[0]).toBe("Downloading the new version");
  expect(readdirSync(join(folder, "bin"))).toHaveLength(2);
}, 30_000);

test("brings the old program back when the new one doesn't connect", async () => {
  connects = false;
  await expect(updateProgram(sign(good()), options, () => {})).rejects.toThrow(
    "The new version couldn't connect, so the old one is back.",
  );
  expect(isOld()).toBe(true);
  expect(existsSync(programBefore(path))).toBe(true);
  expect(events).toEqual(["begin", "restart", "restart"]);
}, 30_000);

test("leaves nothing behind when it goes back twice", async () => {
  connects = false;
  for (let i = 0; i < 2; i++) {
    await expect(
      updateProgram(sign(good()), options, () => {}),
    ).rejects.toThrow("the old one is back");
    expect(readdirSync(join(folder, "bin")).sort()).toEqual([
      "snakeden-helper",
      "snakeden-helper.before",
    ]);
  }
  expect(isOld()).toBe(true);
}, 30_000);

describe("refuses before it downloads", () => {
  const cases: Record<string, () => [SignedRelease, Partial<UpdateOptions>?]> =
    {
      "without a release key": () => [sign(good()), { releaseKey: undefined }],
      "a signature of another key": () => [sign(good(), newKeyPair())],
      "a description that was changed": () => [
        { ...sign(good()), release: { ...good(), version: 3 } },
      ],
      "the same version": () => [sign({ ...good(), version: 1 })],
      "an older version": () => [sign(good()), { version: 3 }],
      "another processor": () => [sign({ ...good(), architecture: "arm64" })],
    };
  for (const [name, make] of Object.entries(cases)) {
    test(name, async () => {
      const [signed, changes] = make();
      await expect(
        updateProgram(signed, { ...options, ...changes }, () => {}),
      ).rejects.toThrow();
      expect(downloads).toEqual([]);
      expect(events).toEqual([]);
      expect(isOld()).toBe(true);
    });
  }
});

describe("refuses a download", () => {
  async function refuses(
    release: Release,
    problem: string,
    changes: Partial<UpdateOptions> = {},
  ) {
    await expect(
      updateProgram(sign(release), { ...options, ...changes }, () => {}),
    ).rejects.toThrow(problem);
    expect(downloads).toHaveLength(1);
    expect(events).toEqual([]);
    expect(isOld()).toBe(true);
    expect(readdirSync(join(folder, "bin"))).toEqual(["snakeden-helper"]);
  }

  test("with another hash", async () => {
    offered = gzipSync("something else");
    await refuses(good(), "doesn't match");
  });

  test("that is a bomb", async () => {
    offered = gzipSync(new Uint8Array(64 * 1024 * 1024));
    const largest = { packed: 1024 * 1024, unpacked: 1024 * 1024 };
    await refuses(good(), "larger than it can be", { largest });
  });

  test("that is too large before it's unpacked", async () => {
    const largest = { packed: 1024 * 1024, unpacked: 2 ** 40 };
    await refuses(good(), "larger than it can be", { largest });
  });

  test("that isn't complete", async () => {
    offered = packed.slice(0, 100_000);
    await refuses(good(), "Couldn't download");
  });

  test("that isn't there", async () => {
    offered = undefined;
    await refuses(good(), "Couldn't download");
  });

  test("that says another version, or doesn't start", async () => {
    await refuses({ ...good(), version: 3 }, "doesn't start");
    downloads = [];
    const text = "not a program";
    offered = gzipSync(text);
    await refuses(
      { ...good(), sha256: sha256(Buffer.from(text)) },
      "doesn't start",
    );
  }, 30_000);
});

test("asks the next address when the first one doesn't have it", async () => {
  options.addresses = ["http://localhost:1", ...options.addresses];
  await updateProgram(sign(good()), options, () => {});
  expect(isOld()).toBe(false);
}, 30_000);

test("the trial changes nothing when the new program has connected", async () => {
  copyFileSync(path, programBefore(path));
  writeFileSync(path, "new program");
  const connected = await watchTrial({
    path,
    hasConnected: async () => true,
    restartService: async () => void events.push("restart"),
  });
  expect(connected).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("new program");
  expect(events).toEqual([]);
});
