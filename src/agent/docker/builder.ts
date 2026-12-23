import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import type { Run } from "../run.ts";
import { writeSafely } from "../store.ts";
import { lastWords } from "./compose.ts";
import { type BuildOptions, DockerError } from "./types.ts";

// renovate: datasource=docker depName=moby/buildkit
const buildkit =
  "moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c";
/** Without the version, as Docker calls an image that was downloaded by its digest. */
export const buildkitDigest = buildkit.replace(/:[^@]*@/, "@");
const gigabyte = 1024 ** 3;
/** Linux doesn't always count the same memory, and another number would mean another builder. */
const memoryStep = gigabyte / 4;
/** An app gets eight times as much of a busy processor. */
const cpuShares = 128;
/** What stays for the next build, such as layers and downloads. */
const cacheBytes = 3 * gigabyte;
const minute = 60_000;

export type BuilderOptions = {
  run: Run;
  socket: string;
  emptyFolder: string;
  builderFolder: string;
  path: string;
  home: string;
  mark: string;
};

/**
 * Builds images with BuildKit in a container of its own. The builder of Docker itself would see all images
 * of the machine, and nobody could limit how much memory it takes.
 */
export class Builder {
  private readonly options: BuilderOptions;
  private readonly name: string;
  private readonly settings: string[];

  constructor(options: BuilderOptions) {
    this.options = options;
    const half = Math.round(totalmem() / 2 / memoryStep) * memoryStep;
    const memory = Math.min(Math.max(half, gigabyte), 4 * gigabyte);
    this.settings = [
      `image=${buildkit}`,
      ...[`memory=${memory}`, `memory-swap=${memory}`],
      ...[`cpu-shares=${cpuShares}`, "restart-policy=no"],
    ];
    const hash = new Bun.CryptoHasher("sha256")
      .update(this.settings.join())
      .digest("hex");
    // With other settings it's another one, for example after an update of the agent.
    this.name = `snakeden-${hash.slice(0, 12)}`;
  }

  async build(options: BuildOptions): Promise<void> {
    const { image, context, dockerfile, labels, secrets, auths } = options;
    const { onLine, signal, timeoutMs } = options;
    await this.prepare();
    try {
      await this.forgetCacheFolders();
      this.writeSettings(auths);
      const { code, error } = await this.start(
        [
          ...["build", "--builder", this.name, "--progress", "plain"],
          // Base images move on too.
          ...["--load", "--pull", "--provenance", "false"],
          ...(await this.withoutPolicies()),
          ...["--tag", image, "--file", dockerfile],
          ...Object.entries(labels).flatMap(([name, value]) => [
            ...["--label", `${name}=${value}`],
          ]),
          ...Object.entries(secrets).flatMap(([name, file]) => [
            ...["--secret", `id=${name},src=${file}`],
          ]),
          ...["--", context],
        ],
        { onLine, signal, timeoutMs },
      );
      if (code !== 0) {
        throw new DockerError(
          lastWords(error).replace(/^ERROR: /, "") ||
            `The build ended with ${code}.`,
        );
      }
    } finally {
      this.writeSettings({});
      await this.tidy();
    }
  }

  /** After a kill, its container can still run. Answers whether there is a builder at all. */
  async stop(): Promise<boolean> {
    const names = this.names();
    for (const name of names) {
      await this.start(["stop", name], { timeoutMs: 2 * minute });
    }
    return names.length > 0;
  }

  /** With all that it has kept for the next build. */
  async remove(): Promise<void> {
    for (const name of this.names()) {
      await this.start(["rm", "--force", name], { timeoutMs: 5 * minute });
    }
    rmSync(this.options.builderFolder, { recursive: true, force: true });
  }

  private names(): string[] {
    const known = join(this.options.builderFolder, "instances");
    return existsSync(known) ? readdirSync(known) : [];
  }

  /**
   * What Docker and Git read in place of root's own settings. A project can name any image to begin with,
   * and would otherwise use every sign-in of the machine for that. It can also have files that look like the
   * inside of a Git repo and name a program that Git then starts. Docker doesn't ask Git, and if a new
   * version does all the same, Git refuses such a folder.
   */
  private writeSettings(auths: BuildOptions["auths"]): void {
    // Docker also looks for its parts there.
    const parts = join(this.options.home, ".docker", "cli-plugins");
    writeSafely(
      join(this.home, "config.json"),
      JSON.stringify({ auths, cliPluginsExtraDirs: [parts] }),
    );
    writeSafely(
      join(this.home, ".gitconfig"),
      "[safe]\n\tbareRepository = explicit\n",
    );
  }

  private get home(): string {
    return join(this.options.builderFolder, "home");
  }

  /**
   * A project can have rules about its own build next to the Dockerfile. Docker would run them here, outside
   * of the builder. Older versions of it don't know them.
   */
  private async withoutPolicies(): Promise<string[]> {
    const { out } = await this.start(["build", "--help"], {});
    return out.includes("--policy") ? ["--policy", "disabled=true"] : [];
  }

  private async prepare(): Promise<void> {
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const names = this.names();
    for (const name of names) {
      if (name === this.name) continue;
      await this.start(["rm", "--force", name], {});
    }
    if (names.includes(this.name)) return;
    const { code, error } = await this.start(
      [
        ...["create", "--name", this.name, "--driver", "docker-container"],
        ...this.settings.flatMap((one) => ["--driver-opt", one]),
      ],
      {},
    );
    if (code !== 0) throw new DockerError(lastWords(error));
  }

  /**
   * A Dockerfile can ask for folders that stay from one build to the next, with `RUN --mount=type=cache`.
   * They go by a name, which two projects can share, and then one could leave programs there for the other.
   * So every build begins without any, also when the one before was killed. Layers stay: what is in them
   * follows from the steps that made them.
   */
  private async forgetCacheFolders(): Promise<void> {
    const name = this.name;
    const forget = async () => {
      // A build that nobody ended could still use one, and what is in use can't be removed.
      await this.start(["stop", name], { timeoutMs: 2 * minute });
      // Only one that runs can look for them.
      const started = await this.start(["inspect", "--bootstrap", name], {
        timeoutMs: 15 * minute,
      });
      if (started.code !== 0) return started.error;
      const { code, error } = await this.start(
        [
          ...["prune", "--builder", name, "--force", "--all"],
          ...["--filter", "type=exec.cachemount"],
        ],
        { timeoutMs: 5 * minute },
      );
      return code === 0 ? undefined : error;
    };
    if ((await forget()) === undefined) return;
    await this.start(["rm", "--force", name], { timeoutMs: 5 * minute });
    await this.prepare();
    const problem = await forget();
    if (problem !== undefined) {
      throw new DockerError(lastWords(problem) || "The builder doesn't start.");
    }
  }

  /** Nobody waits for a build most of the time, so its container ends, and its disk space has a limit. */
  private async tidy(): Promise<void> {
    try {
      const most = ["--max-used-space", String(cacheBytes)];
      await this.start(["prune", "--builder", this.name, "--force", ...most], {
        timeoutMs: 5 * minute,
      });
      await this.start(["stop", this.name], { timeoutMs: 2 * minute });
    } catch (error) {
      console.error("Couldn't tidy up after a build:", error);
    }
  }

  private start(
    command: string[],
    options: Pick<
      NonNullable<Parameters<Run>[1]>,
      "timeoutMs" | "onLine" | "signal"
    >,
  ) {
    const { run, socket, emptyFolder, path, mark, builderFolder } =
      this.options;
    return run(
      [
        ...["env", "--ignore-environment", `--chdir=${emptyFolder}`],
        ...[`PATH=${path}`, `HOME=${this.home}`, "LC_ALL=C"],
        ...[`DOCKER_HOST=unix://${socket}`, `BUILDX_CONFIG=${builderFolder}`],
        `DOCKER_CONFIG=${this.home}`,
        // Docker would ask Git about the code, in its folder and as root. See `writeSettings`.
        "BUILDX_GIT_INFO=false",
        ...[mark, "docker", "buildx", ...command],
      ],
      options,
    );
  }
}
