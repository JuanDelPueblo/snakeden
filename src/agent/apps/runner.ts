import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Owner } from "../../config/app-settings.ts";
import {
  type App,
  composeFile,
  readApp,
  settingsFile,
  traefikFile,
} from "../../config/app.ts";
import {
  denNetwork,
  denNetworkRange,
  sharedNetwork,
  sharedNetworkRange,
} from "../../config/compose.ts";
import { closingsOf, openingsOf } from "../../config/openings.ts";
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
import { envFile, type Layout } from "./layout.ts";
import type { KeptLogs } from "./logs.ts";
import {
  missingMount,
  missingWords,
  projectOf,
  requireSpace,
} from "./prepare.ts";
import { hideSecrets } from "./secrets.ts";
import type { Version } from "./state.ts";
import type { Builds } from "./builds.ts";
import { AppProblem } from "./types.ts";
import type { Volumes } from "./volumes.ts";

export type RunnerOptions = {
  layout: Layout;
  docker: Docker;
  firewall: Firewall;
  keptLogs: KeptLogs;
  volumes: Volumes;
  traefik: Traefik;
  timing: HealthTiming;
  /** What every Compose file can use, besides the folders of the app. */
  variables: Record<string, string>;
  isMounted: (path: string) => boolean;
  leastFreeBytes: number;
  builds: Builds;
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
  async bringUp(
    app: string,
    version: Version,
    step: Step,
    /** Nobody has asked for it now. */
    byItself = false,
  ): Promise<void> {
    const { docker, timing, atPoint } = this.options;
    step("Starting the app");
    try {
      await this.start(app, version, step, byItself);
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
    await this.waitUntilReady(app, version, step);
  }

  async waitUntilReady(
    app: string,
    version: Version,
    step: Step,
  ): Promise<void> {
    const { docker, traefik, timing } = this.options;
    step("Waiting until it works");
    await waitUntilHealthy(docker, app, version, traefik, timing);
  }

  /** Only while the app doesn't run, or it could change its folders after somebody has looked at them. */
  private async start(
    app: string,
    version: Version,
    step: Step,
    byItself: boolean,
  ): Promise<void> {
    const { docker, atPoint } = this.options;
    await this.ensureImages(app, version, byItself, step);
    await this.ensureNetworks(app);
    await this.prepareFolders(app, version);
    await atPoint("starting");
    const project = this.project(app);
    if (this.deployed(app)?.settings.tailscale) {
      // Its networks have to be there before anybody can let them out.
      await docker.create(project);
      await this.allow(app);
    }
    await docker.up(project);
  }

  /** Gives the app what its files ask for in the network. */
  async allow(app: string): Promise<void> {
    const { docker, firewall } = this.options;
    const found = this.deployed(app);
    await firewall.allow(app, {
      openings: found ? openingsOf(found) : [],
      closings: found ? closingsOf(found) : [],
      waysOut: found?.settings.tailscale ? await docker.bridges(app) : [],
    });
  }

  /** The app as its deployed files describe it. */
  private deployed(app: string): App | undefined {
    const { folder } = this.options.layout.app(app);
    const files = [composeFile, settingsFile].flatMap((name) => {
      const path = join(folder, name);
      return existsSync(path)
        ? [[name, readFileSync(path, "utf8")] as const]
        : [];
    });
    return files.length > 0 ? readApp(app, new Map(files)).app : undefined;
  }

  /** Somebody may have removed what was built here, and no registry has it. */
  private async ensureImages(
    app: string,
    { builds = [], services }: Version,
    byItself: boolean,
    step: Step = () => {},
  ): Promise<void> {
    const images = services.map(({ image }) => image);
    const { secrets } = this.options.layout.app(app);
    const work = { secrets, step, byItself };
    await this.options.builds.ensure(app, builds, images, work);
  }

  private async prepareFolders(app: string, version: Version): Promise<void> {
    const { layout, volumes } = this.options;
    const { data, cache } = layout.app(app);
    const { owner } = version;
    // Docker would make what is missing for root, and then an app that runs as somebody else can't write.
    const isNew = {
      APP_DATA: await volumes.create(data, owner),
      APP_CACHE: await volumes.create(cache, owner),
    };
    for (const folder of version.folders) {
      const { in: place, path } = folder;
      const volume = place === "APP_DATA" ? data : cache;
      const fill = (at: string) => this.fill(at, folder, owner);
      if (path === "" && isNew[place]) await fill(volume);
      await volumes.createIn(volume, path, owner, fill);
    }
  }

  /** Does for a new folder what Docker does for a new volume, so that a file made for volumes works. */
  private async fill(
    folder: string,
    { uses = [] }: Version["folders"][number],
    owner: Owner | undefined,
  ): Promise<void> {
    const { docker, volumes, layout, leastFreeBytes } = this.options;
    const isEmpty = () => readdirSync(folder).length === 0;
    for (const { image, target } of uses) {
      if (!isEmpty()) break;
      requireSpace(layout.root, leastFreeBytes);
      await docker.copyFromImage(image, target, folder);
    }
    // Who runs in the container as somebody else than its image expects has to own what is there.
    const wanted = owner ?? uses.find(({ user }) => user)?.user;
    if (wanted) return await volumes.giveTo(folder, wanted);
    const usual = uses.find(({ imageUser }) => imageUser)?.imageUser;
    if (usual && isEmpty() && statSync(folder).uid === 0) {
      await volumes.giveTo(folder, usual);
    }
  }

  /** Removes the containers, so that Docker can't start any of them again by itself. */
  async takeDown(app: string, logs: "last" | "failed" = "last"): Promise<void> {
    const { docker, keptLogs } = this.options;
    await keptLogs.saveFrom(docker, app, logs);
    const { folder, secrets } = this.options.layout.app(app);
    const hasFiles =
      existsSync(join(folder, composeFile)) &&
      existsSync(join(secrets, envFile));
    await docker.down(app, hasFiles ? this.project(app) : undefined);
  }

  /** Runs an automation, and answers with its exit code. */
  async runJob(
    app: string,
    version: Version,
    service: string,
    onLine: (line: string) => void,
    timeoutMs: number,
  ): Promise<number> {
    const { docker } = this.options;
    await this.ensureImages(app, version, true);
    await this.ensureNetworks(app);
    await this.prepareFolders(app, version);
    return await docker.runOnce(this.project(app), service, onLine, timeoutMs);
  }

  /** Runs the command of an automation in a part of the app that runs already. */
  async runCommand(
    app: string,
    { in: part, command, user }: { in: string; command: string; user?: string },
    id: string,
    onLine: (line: string) => void,
    timeoutMs: number,
  ): Promise<number> {
    const { docker } = this.options;
    const container = (await docker.containers(app)).find(
      ({ service, isOneOff, state }) =>
        service === part && !isOneOff && state === "running",
    );
    if (!container) {
      throw new AppProblem(
        `${part} doesn't run now, and the command needs it. Look at the state of the app.`,
      );
    }
    let last = "";
    const code = await docker.exec(container, {
      ...{ command, id, timeoutMs },
      ...(user && { user }),
      onLine: (line) => onLine((last = line)),
    });
    if (code === undefined) {
      throw new AppProblem(
        "The connection to the command was lost, so SnakeDen ended it. Run it again.",
      );
    }
    if (code === 127 && /exec: "sh": executable file not found/.test(last)) {
      throw new AppProblem(
        `${part} has no shell, so no command can run in it. Use another image for this automation.`,
      );
    }
    return code;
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
    if (version) await this.allow(app);
    else {
      await firewall.allow(app, { openings: [], closings: [], waysOut: [] });
    }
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
    const isKnown = error instanceof AppProblem || error instanceof DockerError;
    // One without words would leave nothing to look at, so the log gets it too.
    if (!isKnown || error.message === "") {
      console.error(`${app}:`, error);
      return "Something unexpected went wrong. The log of the machine has the details.";
    }
    const { secrets, nextSecrets } = this.options.layout.app(app);
    const text =
      error instanceof DockerError ? wordsFor(error.message) : error.message;
    return shorten(hideSecrets(text, [secrets, nextSecrets]), 700);
  }

  private async ensureNetworks(app: string): Promise<void> {
    const networks = this.deployed(app)?.compose?.networks ?? [];
    const usesDen = networks.some(({ key, name = key }) => name === denNetwork);
    await this.ensureNetwork(sharedNetwork, sharedNetworkRange);
    if (usesDen) await this.ensureNetwork(denNetwork, denNetworkRange);
  }

  private async ensureNetwork(
    name: string,
    { subnet, gateway, range }: typeof sharedNetworkRange,
  ): Promise<void> {
    const network = { name, subnet, gateway, range };
    if (await this.options.docker.ensureNetwork(network)) return;
    console.error(
      `The network ${name} has other addresses than it should, and containers use it. Stop all apps, remove it, and start them again.`,
    );
  }

  private project(app: string): Project {
    const { folder, secrets } = this.options.layout.app(app);
    return projectOf(this.options, app, folder, secrets);
  }
}

function wordsFor(message: string): string {
  if (/toomanyrequests|rate limit/i.test(message)) {
    return "The registry doesn't let this machine download more images for now. Try again in a few hours.";
  }
  if (/no space left/i.test(message)) {
    return "The disk of this machine is full. Free up some space, and try again.";
  }
  if (/manifest unknown|not found/i.test(message)) {
    return `Docker can't find something: ${message}`;
  }
  return `Docker says: ${message}`;
}
