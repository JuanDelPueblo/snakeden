import { existsSync, lstatSync, readFileSync } from "node:fs";
import { chown, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Docker, DockerError, type Project } from "../docker/types.ts";
import { shorten, writeSafely } from "../store.ts";
import type { Step } from "../system.ts";
import type { Firewall } from "./firewall.ts";
import {
  type HealthTiming,
  judge,
  type Traefik,
  waitUntilHealthy,
} from "./health.ts";
import { type AppPaths, type Layout, traefikFile } from "./layout.ts";
import type { KeptLogs } from "./logs.ts";
import { missingMount, missingWords, projectOf } from "./prepare.ts";
import { hideSecrets } from "./secrets.ts";
import type { Version } from "./state.ts";
import { AppProblem } from "./types.ts";

/** The network on which Traefik reaches the apps. */
const sharedNetwork = "proxy";

export type RunnerOptions = {
  layout: Layout;
  docker: Docker;
  firewall: Firewall;
  keptLogs: KeptLogs;
  traefik: Traefik;
  timing: HealthTiming;
  /** What every Compose file can use, besides the folders of the app. */
  variables: Record<string, string>;
  isMounted: (path: string) => boolean;
  /** Called between the parts of a change. */
  atPoint: (name: string) => Promise<void>;
};

/** Starts and stops what is deployed. It decides nothing, and remembers nothing. */
export class Runner {
  private readonly options: RunnerOptions;

  constructor(options: RunnerOptions) {
    this.options = options;
  }

  /** Starts an app, and throws an `AppProblem` unless it works. */
  async bringUp(app: string, version: Version, step: Step): Promise<void> {
    const { docker, traefik, timing, atPoint } = this.options;
    step("Starting the app");
    try {
      await this.start(app, version);
    } catch (error) {
      // Compose only says that something didn't start. The containers say why.
      const containers = await docker.containers(app).catch(() => []);
      const late = timing.crashingMs + 1;
      const verdict = judge(version.services, containers, late, timing);
      const isAboutOthers = /dependency|didn't complete/.test(`${error}`);
      if (verdict.is === "bad" || (verdict.is === "waiting" && isAboutOthers))
        throw new AppProblem(verdict.why);
      throw error;
    }
    await atPoint("up");
    step("Waiting until it works");
    await waitUntilHealthy(docker, app, version, traefik, timing);
  }

  async start(app: string, version: Version): Promise<void> {
    const { docker, layout, atPoint } = this.options;
    await docker.ensureNetwork(sharedNetwork);
    for (const folder of version.folders) {
      await makeFolder(layout.app(app), folder);
    }
    await atPoint("starting");
    await docker.up(this.project(app));
  }

  /** Removes the containers, so that Docker can't start any of them again by itself. */
  async takeDown(app: string, logs: "last" | "failed" = "last"): Promise<void> {
    const { docker, keptLogs } = this.options;
    await keptLogs.saveFrom(docker, app, logs);
    await docker.down(app);
  }

  /** Runs an automation, and answers with its exit code. */
  async runJob(
    app: string,
    service: string,
    onLine: (line: string) => void,
    timeoutMs: number,
  ): Promise<number> {
    const { docker } = this.options;
    await docker.ensureNetwork(sharedNetwork);
    return await docker.runOnce(this.project(app), service, onLine, timeoutMs);
  }

  /**
   * Makes the app reachable as its files say: the file for Traefik, and the ports in the firewall.
   * Without a version, nothing leads to it any more.
   */
  async connect(app: string, version: Version | undefined): Promise<void> {
    const { layout, firewall } = this.options;
    const { folder, traefik } = layout.app(app);
    const source = join(folder, traefikFile);
    if (version && existsSync(source)) {
      writeSafely(traefik, readFileSync(source, "utf8"), 0o644);
    } else {
      await rm(traefik, { force: true });
    }
    await firewall.open(app, version?.ports ?? []);
  }

  missingMount(version: Version): string | undefined {
    return missingMount(version, this.options.isMounted);
  }

  requireMounts(version: Version): void {
    const missing = this.missingMount(version);
    if (missing) throw new AppProblem(missingWords(missing));
  }

  /** The words for a person, without any secret of the app. */
  explain(app: string, error: unknown): string {
    if (!(error instanceof AppProblem) && !(error instanceof DockerError)) {
      console.error(`${app}:`, error);
      return "Something unexpected went wrong. The log of the machine has the details.";
    }
    const { secrets, nextSecrets } = this.options.layout.app(app);
    const text =
      error instanceof DockerError ? wordsFor(error.message) : error.message;
    return shorten(hideSecrets(text, [secrets, nextSecrets]), 700);
  }

  private project(app: string): Project {
    const { folder, secrets } = this.options.layout.app(app);
    return projectOf(this.options, app, folder, secrets);
  }
}

/** Makes a missing folder inside the data or the cache of an app, for the user who writes to it. */
async function makeFolder(
  { data, cache }: AppPaths,
  { path, user, group }: Version["folders"][number],
): Promise<void> {
  const top = path.startsWith(`${data}/`) ? data : cache;
  await mkdir(top, { recursive: true });
  let folder = top;
  for (const name of path.slice(top.length + 1).split("/")) {
    folder = join(folder, name);
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    // What is there is the app's own. A link could lead anywhere, so root doesn't follow it.
    if (stat && !stat.isDirectory()) return;
    if (stat) continue;
    await mkdir(folder);
    if (user || group) await chown(folder, user, group);
  }
}

function wordsFor(message: string): string {
  if (/toomanyrequests|rate limit/i.test(message)) {
    return "The registry doesn't let this machine download more images for now. Try again in a few hours.";
  }
  if (/no space left/i.test(message)) {
    return "The disk of this machine is full. Free some space, and try again.";
  }
  if (/manifest unknown|not found/i.test(message)) {
    return `Docker can't find something: ${message}`;
  }
  return `Docker says: ${message}`;
}
