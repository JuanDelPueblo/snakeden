import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import type { Run } from "../run.ts";
import { lastWords } from "./compose.ts";
import { type BuildOptions, DockerError } from "./types.ts";

// renovate: datasource=docker depName=moby/buildkit
const buildkit =
  "moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c";
const gigabyte = 1024 ** 3;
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
    const memory = Math.round(
      Math.min(Math.max(totalmem() / 2, gigabyte), 4 * gigabyte),
    );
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
    const { image, context, dockerfile, labels, secrets } = options;
    const { onLine, signal, timeoutMs } = options;
    await this.prepare();
    try {
      const { code, error } = await this.start(
        [
          ...["build", "--builder", this.name, "--progress", "plain"],
          // Base images move on too.
          ...["--load", "--pull", "--provenance", "false"],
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
      await this.tidy();
    }
  }

  private async prepare(): Promise<void> {
    const { builderFolder } = this.options;
    mkdirSync(builderFolder, { recursive: true, mode: 0o700 });
    const known = join(builderFolder, "instances");
    const names = existsSync(known) ? readdirSync(known) : [];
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
    const { run, socket, emptyFolder, path, mark, home, builderFolder } =
      this.options;
    return run(
      [
        ...["env", "--ignore-environment", `--chdir=${emptyFolder}`],
        ...[`PATH=${path}`, `HOME=${home}`, "LC_ALL=C"],
        ...[`DOCKER_HOST=unix://${socket}`, `BUILDX_CONFIG=${builderFolder}`],
        ...[mark, "docker", "buildx", ...command],
      ],
      options,
    );
  }
}
