import { type Subprocess, spawn } from "bun";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { sleep } from "./connection.ts";
import type { JobRunner } from "./requests.ts";
import type { Run } from "./run.ts";
import type { ServiceControl } from "./service.ts";
import { AgentProblem } from "./system.ts";

/**
 * In a container, no systemd starts the agent again or keeps it off while somebody changes its keys. The
 * first process does that, and `snakeden join` in another process of the container talks to it with files.
 */
const folder = "/run/snakeden-container";
const patienceMs = 90_000;

/** The number of a process, and when it started. Linux gives the number to others later. */
type Mark = { id: number; startedAt: string };

function startOf(id: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${id}/stat`, "utf8");
    // The name of the program is in brackets and can have spaces.
    const parts = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return parts[0] === "Z" ? undefined : parts[19];
  } catch {
    return undefined;
  }
}

function markOf(name: string, at: string): Mark | undefined {
  try {
    const mark = JSON.parse(readFileSync(join(at, name), "utf8")) as Mark;
    return startOf(mark.id) === mark.startedAt ? mark : undefined;
  } catch {
    return undefined;
  }
}

function writeMark(name: string, id: number, at: string): void {
  mkdirSync(at, { recursive: true, mode: 0o700 });
  const startedAt = startOf(id);
  if (startedAt !== undefined) {
    writeFileSync(join(at, name), JSON.stringify({ id, startedAt }));
  }
}

/** Ends the agent and waits for that. Whoever watches over it starts it again, unless it's held. */
async function end(at: string): Promise<void> {
  const mark = markOf("agent", at);
  if (!mark) return;
  const isThere = () => startOf(mark.id) === mark.startedAt;
  process.kill(mark.id, "SIGTERM");
  const limit = performance.now() + patienceMs;
  while (isThere()) {
    if (performance.now() > limit) process.kill(mark.id, "SIGKILL");
    await Bun.sleep(100);
  }
}

/** How the commands in the container control the agent in it. */
export function containerService(at = folder): ServiceControl {
  const held = join(at, "held");
  async function restart(): Promise<void> {
    rmSync(held, { force: true });
    await end(at);
  }
  return {
    restart,
    install: restart,
    async stop() {
      mkdirSync(at, { recursive: true, mode: 0o700 });
      writeFileSync(held, "");
      await end(at);
    },
    isRunning: async () => markOf("agent", at) !== undefined,
    removeProgram: async () => {},
  };
}

/** Jobs that outlive the agent are processes of their own. */
export function containerJobs(program: string[], at = folder): JobRunner {
  const name = (id: string) => `job-${id.replace(/[^\w-]/g, "")}`;
  return {
    async start(id) {
      const child = spawn([...program, "job", id], {
        stdio: ["ignore", "inherit", "inherit"],
        detached: true,
      });
      writeMark(name(id), child.pid, at);
      child.unref();
    },
    isRunning: async (id) => markOf(name(id), at) !== undefined,
  };
}

export type SuperviseOptions = {
  /** Runs the agent. */
  command: string[];
  hasJoined: () => boolean;
  /** Why the container can't work as it was started. */
  findProblem: () => Promise<string | undefined>;
  /** What the agent ends with when starting it again can't help. */
  cannotRun: number;
  say?: (line: string) => void;
  at?: string;
  everyMs?: number;
  pauseMs?: number;
};

/** The first process of the container: runs the agent for as long as the machine is in a den. */
export async function supervise(
  options: SuperviseOptions,
  signal: AbortSignal,
): Promise<void> {
  const { command, hasJoined, say = console.log, at = folder } = options;
  const { everyMs = 500, pauseMs = 5_000 } = options;
  const held = join(at, "held");
  mkdirSync(at, { recursive: true, mode: 0o700 });
  // They are from before a restart of the container.
  for (const name of readdirSync(at)) rmSync(join(at, name));
  let child: Subprocess | undefined;
  signal.addEventListener("abort", () => child?.kill("SIGTERM"));

  let told = "";
  const tell = (line: string) => {
    if (line !== told) say(line);
    told = line;
  };
  while (!signal.aborted) {
    const problem = await options.findProblem();
    if (problem) {
      tell(problem);
      await sleep(pauseMs, signal);
      continue;
    }
    if (!hasJoined()) {
      tell(
        'This machine hasn\'t joined a den. Open SnakeDen, choose "Add machine", and run the command that it shows in the shell of this machine.',
      );
      await sleep(everyMs, signal);
      continue;
    }
    if (existsSync(held)) {
      await sleep(everyMs, signal);
      continue;
    }
    told = "";
    child = spawn(command, { stdio: ["ignore", "inherit", "inherit"] });
    writeMark("agent", child.pid, at);
    const code = await child.exited;
    rmSync(join(at, "agent"), { force: true });
    if (signal.aborted) return;
    // Somebody has to change something first, and that ends with a restart.
    if (code === options.cannotRun) writeFileSync(held, "");
    // After an ordinary end, somebody has asked for a restart.
    else if (code !== 0) await sleep(pauseMs, signal);
  }
}

/** The label in the image, with which the agent finds the container that it runs in. */
const label = "io.github.juandelpueblo.snakeden=agent";

/**
 * Docker looks for the folders of the apps on the machine and not in this container. Elsewhere on the
 * machine, each app would start with an empty folder, and its data would seem to be lost.
 */
export async function problemOfMount(
  run: Run,
  dataFolder: string,
): Promise<string | undefined> {
  const list = await run([
    ...["docker", "ps", "--quiet", "--no-trunc"],
    ...["--filter", `label=${label}`],
  ]).catch(() => undefined);
  if (!list || list.code !== 0) {
    return "Docker doesn't answer. The container needs /var/run/docker.sock of the machine.";
  }
  const ids = list.out.split("\n").filter(Boolean);
  const own = ids.length > 0 && (await run(["docker", "inspect", ...ids]));
  const containers = own
    ? (JSON.parse(own.out) as {
        Mounts: { Source: string; Destination: string }[];
      }[])
    : [];
  const mounts = containers.flatMap(({ Mounts }) =>
    Mounts.filter(({ Destination }) => Destination === dataFolder),
  );
  if (containers.length > 1) {
    return "Two containers of SnakeDen's agent run on this machine. Stop one of them.";
  }
  return mounts.some(({ Source }) => Source === dataFolder)
    ? undefined
    : `The folder ${dataFolder} must have the same path on the machine and in the container. Correct "volumes" and SNAKEDEN_FOLDER.`;
}

export function requireFolder(dataFolder: string): void {
  if (/^\/mnt\/[^/]+\/.+/.test(dataFolder)) return;
  throw new AgentProblem(
    `SNAKEDEN_FOLDER is ${dataFolder}. Set it to a folder on a pool, such as /mnt/tank/apps/snakeden.`,
  );
}
