import {
  closeSync,
  createWriteStream,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { sleep } from "./connection.ts";
import type { Architecture, SignedRelease } from "./protocol.ts";
import { run } from "./run.ts";
import { releaseText, verifyText } from "./seal.ts";
import { syncFolder } from "./store.ts";
import { HelperProblem, type Step } from "./system.ts";

export const programPath = "/var/lib/snakeden/bin/snakeden-helper";
/** Where the program before the last update stays. */
export const programBefore = (path: string) => `${path}.before`;

/** How long a new program has to connect to the den, before the old one comes back. */
export const trialMs = 5 * 60_000;

export type UpdateOptions = {
  path: string;
  /** The addresses of the den, in the order in which to try them. */
  addresses: string[];
  releaseKey: string | undefined;
  /** Of the program that runs now. */
  version: number;
  architecture: Architecture;
  trial: Trial;
  largest?: { packed: number; unpacked: number };
};

export const wentBack =
  "The new version couldn't connect, so the old one is back.";

/**
 * Brings the old program back when the new one doesn't connect. It's a process of its own that runs the old
 * program, so it works even if the new one doesn't start, and after a restart of the machine.
 */
export type Trial = {
  begin(version: number): Promise<void>;
  /** Resolves when it's over, with whether the new program has connected. */
  end(): Promise<boolean>;
  restartService(): Promise<void>;
};

const largestProgram = {
  packed: 200 * 1024 * 1024,
  unpacked: 400 * 1024 * 1024,
};

/** Replaces the program with a signed one. Throws a `HelperProblem` when the one before still runs. */
export async function updateProgram(
  { release, signature }: SignedRelease,
  options: UpdateOptions,
  step: Step,
): Promise<void> {
  const { path, releaseKey, trial } = options;
  if (!releaseKey) {
    throw new HelperProblem(
      "This machine can't update by itself. Run the command with --update on it.",
    );
  }
  if (!verifyText(releaseKey, releaseText(release), signature)) {
    throw new HelperProblem(
      "The new version isn't signed by the makers of SnakeDen, so it wasn't installed.",
    );
  }
  if (release.architecture !== options.architecture) {
    throw new HelperProblem("The new version is for another processor.");
  }
  if (release.version <= options.version) {
    throw new HelperProblem("This machine already has this version.");
  }

  const draft = `${path}.new`;
  try {
    step("Downloading the new version");
    const sha256 = await download(draft, options);
    if (sha256 !== release.sha256) {
      throw new HelperProblem(
        "The download doesn't match the new version, so it wasn't installed. Try again.",
      );
    }
    step("Checking the new version");
    const said = await versionOf(draft);
    if (said !== versionLine(release.version, release.architecture)) {
      throw new HelperProblem(
        "The new version doesn't start on this machine, so it wasn't installed.",
      );
    }
    keepBefore(path);
    await trial.begin(release.version);
    replace(draft, path);
  } finally {
    rmSync(draft, { force: true });
  }
  step("Waiting for the new version to connect");
  try {
    await trial.restartService();
  } catch (error) {
    // The trial notices that nothing connects.
    console.error("Couldn't restart the service:", error);
  }
  if (!(await trial.end())) {
    throw new HelperProblem(wentBack);
  }
}

/** What the command `version` prints. An older program reads it before an update, so it must stay like this. */
export const versionLine = (version: number, architecture: string) =>
  `snakeden-helper ${version} ${architecture}`;

async function versionOf(program: string): Promise<string | undefined> {
  try {
    const { code, out } = await run([program, "version"], {
      timeoutMs: 20_000,
    });
    return code === 0 ? out.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Unpacks while it downloads, and stops at the limits. Returns the hash of the program. */
async function download(
  to: string,
  { addresses, architecture, largest = largestProgram }: UpdateOptions,
): Promise<string> {
  let problem: unknown;
  for (const address of addresses) {
    try {
      const response = await fetch(
        `${address}/helper/program/${architecture}.gz`,
        { redirect: "error", signal: AbortSignal.timeout(20 * 60_000) },
      );
      if (!response.ok || !response.body) {
        throw new Error(`${address} answered with ${response.status}.`);
      }
      return await unpack(response.body, to, largest);
    } catch (error) {
      if (error instanceof HelperProblem) throw error;
      console.error("The download failed:", error);
      problem = error;
    }
  }
  throw (problem as { code?: string })?.code === "ENOSPC"
    ? new HelperProblem(
        "The disk is full. Free some space on this machine, and try again.",
      )
    : new HelperProblem("Couldn't download the new version. Try again later.");
}

async function unpack(
  body: ReadableStream<Uint8Array>,
  to: string,
  largest: { packed: number; unpacked: number },
): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  const limit = (most: number, see: (chunk: Uint8Array) => void = () => {}) =>
    async function* (chunks: AsyncIterable<Uint8Array>) {
      let size = 0;
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > most) {
          throw new HelperProblem(
            "The new version is larger than it can be, so it wasn't installed.",
          );
        }
        see(chunk);
        yield chunk;
      }
    };
  await pipeline(
    body,
    limit(largest.packed),
    createGunzip(),
    limit(largest.unpacked, (chunk) => hash.update(chunk)),
    createWriteStream(to, { mode: 0o700 }),
  );
  const file = openSync(to, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  return hash.digest("hex");
}

function keepBefore(path: string): void {
  const before = programBefore(path);
  const draft = `${before}.new`;
  rmSync(draft, { force: true });
  linkSync(path, draft);
  renameSync(draft, before);
  // A rename does nothing when both are the same file already, as after an update that went back.
  rmSync(draft, { force: true });
  syncFolder(dirname(path));
}

/** With a rename, there is no moment without a program. */
function replace(draft: string, path: string): void {
  renameSync(draft, path);
  syncFolder(dirname(path));
}

/** What the trial does. True when the new program has connected. */
export async function watchTrial(options: {
  path: string;
  /** Whether the new version runs and the den has answered it. */
  hasConnected(): Promise<boolean>;
  restartService(): Promise<void>;
  waitMs?: number;
  everyMs?: number;
}): Promise<boolean> {
  const { path, waitMs = trialMs, everyMs = 1000 } = options;
  const end = performance.now() + waitMs;
  while (performance.now() < end) {
    if (await options.hasConnected()) return true;
    await sleep(everyMs);
  }
  const before = programBefore(path);
  if (existsSync(before)) {
    const draft = join(dirname(path), "snakeden-helper.back");
    rmSync(draft, { force: true });
    // The one before stays as well, because the trial itself runs from it.
    linkSync(before, draft);
    replace(draft, path);
    rmSync(draft, { force: true });
  }
  await options.restartService();
  return false;
}
