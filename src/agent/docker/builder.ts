import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import type { Run } from "../run.ts";
import { writeSafely } from "../store.ts";
import { lastWords } from "./compose.ts";
import { type BuildOptions, DockerError, OutOfMemory } from "./types.ts";

// renovate: datasource=docker depName=moby/buildkit
const buildkit =
  "moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c";
/** Without the version, as Docker calls an image that was downloaded by its digest. */
export const buildkitDigest = buildkit.replace(/:[^@]*@/, "@");
const megabyte = 1024 ** 2;
const gigabyte = 1024 ** 3;
/** Linux doesn't always count the same memory, and another number would mean another builder. */
const memoryStep = gigabyte / 4;
/** An app gets eight times as much of a busy processor. */
const cpuShares = 128;
/** What stays for the next build, such as layers and downloads. */
const cacheBytes = 3 * gigabyte;
const minute = 60_000;

/** What a build gets when nobody says otherwise. */
export function usualMemory(total = totalmem()): number {
  const half = Math.round(total / 2 / memoryStep) * memoryStep;
  return Math.min(Math.max(half, gigabyte), 4 * gigabyte);
}

/**
 * What a build gets at most: all except for what Linux and this service need. The apps next to it can need
 * more than is left then. Their memory moves into swap, which on SnakeDen's own system is compressed memory.
 * When even that is full, Linux ends the build. See `goFirst`.
 */
export const mostMemory = (total = totalmem()): number =>
  Math.max(total - Math.max(total / 8, 640 * megabyte), usualMemory(total));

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
    const memory = usualMemory();
    this.settings = [
      `image=${buildkit}`,
      // Without swap, because a build would fill what the apps need while it runs.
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
    const { onLine, signal, timeoutMs, isFresh = false } = options;
    await this.prepare();
    try {
      await this.forgetCacheFolders();
      const memory = await this.limitMemory(options);
      this.writeSettings(auths);
      const { code, error } = await this.start(
        [
          ...["build", "--builder", this.name, "--progress", "plain"],
          // Base images move on too.
          ...["--load", "--pull", "--provenance", "false"],
          ...(isFresh ? ["--no-cache"] : []),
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
        if (await this.wasShort(error)) throw new OutOfMemory(shortOf(memory));
        throw new DockerError(
          lastWords(error).replace(/^ERROR: /, "") ||
            `The build ended with ${code}.`,
        );
      }
    } finally {
      this.writeSettings({});
      await this.tidy(signal.aborted);
    }
  }

  /** Each build can have a limit of its own, and what the builder keeps for the next one stays. */
  private async limitMemory({
    memory: wanted,
    onLine,
  }: BuildOptions): Promise<number> {
    const most = mostMemory();
    const asked = wanted === undefined ? usualMemory() : wanted * megabyte;
    const memory = Math.floor(Math.min(asked, most));
    if (asked > most) {
      onLine(`This machine gives a build ${gibibytes(most)} of memory at most`);
    }
    const { code, error } = await this.docker(
      [
        ...["container", "update", "--memory", String(memory)],
        ...["--memory-swap", String(memory), this.container],
      ],
      { timeoutMs: minute },
    );
    if (code !== 0) throw new DockerError(lastWords(error));
    await this.goFirst();
    return memory;
  }

  /**
   * When the whole machine runs out of memory, Linux ends the program that costs the most by its count. An
   * app could be that one. So everything in the builder counts as the first to go. Steps of a build begin
   * with the number of the program that starts them.
   */
  private async goFirst(): Promise<void> {
    const pid = await this.ask("{{.State.Pid}}");
    try {
      if (!/^[1-9]\d*$/.test(pid)) throw new Error("The builder has no pid.");
      for (const one of [pid, ...startedBy(pid)]) {
        writeFileSync(`/proc/${one}/oom_score_adj`, "1000");
      }
    } catch (error) {
      console.error("Linux may end an app before a build:", error);
    }
  }

  /** Whether Linux has ended a program of the last build, because it had no memory left. */
  private async wasShort(error: string): Promise<boolean> {
    // Docker hears of it a moment later than the build.
    const looksLikeIt =
      /exit code: 137|signal: (9|killed)|\bkilled\b|cannot allocate memory|closing transport|connection (error|reset)|EOF/i;
    const tries = looksLikeIt.test(error) ? 5 : 1;
    for (let i = 0; i < tries; i++) {
      if (i > 0) await Bun.sleep(400);
      if ((await this.ask("{{.State.OOMKilled}}")) === "true") return true;
    }
    return false;
  }

  /** What Docker knows about the container of the builder. */
  private async ask(format: string): Promise<string> {
    const { out } = await this.docker(
      ["container", "inspect", "--format", format, this.container],
      { timeoutMs: minute },
    );
    return out.trim();
  }

  private get container(): string {
    return `buildx_buildkit_${this.name}0`;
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
  private async tidy(isStopped: boolean): Promise<void> {
    try {
      if (isStopped) {
        // Somebody waits for the end now. The build after the next one makes room again.
        const stop = ["container", "stop", "--time", "2", this.container];
        await this.docker(stop, { timeoutMs: minute });
        return;
      }
      const most = ["--max-used-space", String(cacheBytes)];
      await this.start(["prune", "--builder", this.name, "--force", ...most], {
        timeoutMs: 5 * minute,
      });
      await this.start(["stop", this.name], { timeoutMs: 2 * minute });
    } catch (error) {
      console.error("Couldn't tidy up after a build:", error);
    }
  }

  private start(command: string[], options: StartOptions) {
    return this.docker(["buildx", ...command], options);
  }

  private docker(command: string[], options: StartOptions) {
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
        ...[mark, "docker", ...command],
      ],
      options,
    );
  }
}

/** All programs that one has started, and those that they have started. */
function startedBy(pid: string): string[] {
  return readdirSync(`/proc/${pid}/task`)
    .flatMap((thread) =>
      readFileSync(`/proc/${pid}/task/${thread}/children`, "utf8").split(" "),
    )
    .filter(Boolean)
    .flatMap((child) => [child, ...startedBy(child)]);
}

type StartOptions = Pick<
  NonNullable<Parameters<Run>[1]>,
  "timeoutMs" | "onLine" | "signal"
>;

const gibibytes = (bytes: number) =>
  `${Math.floor((bytes / gigabyte) * 10) / 10} GiB`;

function shortOf(memory: number): string {
  const most = Math.floor(mostMemory() / megabyte);
  // Half a step more wouldn't help anybody.
  if (memory / megabyte > most * 0.9) {
    return `The build ran out of memory. This machine can't give it more than ${gibibytes(memory)}.`;
  }
  const next = Math.floor(Math.min((memory / megabyte) * 2, most));
  const whole = Math.floor(next / 1024);
  const text = whole * gigabyte > memory ? `${whole}GiB` : `${next}MiB`;
  return `The build ran out of memory. Its limit is ${gibibytes(memory)}. To raise it, add memory = "${text}" to its [[build]] in app.toml.`;
}
