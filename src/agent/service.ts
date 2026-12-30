import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Access } from "./access.ts";
import { layoutOf } from "./apps/layout.ts";
import { Registries } from "./apps/registries.ts";
import { sleep } from "./connection.ts";
import type { HostKind } from "./host.ts";
import {
  programBefore,
  programPath,
  type Trial,
  trialMs,
  watchTrial,
} from "./release.ts";
import type { JobRunner } from "./requests.ts";
import { run } from "./run.ts";
import { flag, object, optional, text, whole } from "./shape.ts";
import { dataFolder, readJson, type Store, writeSafely } from "./store.ts";
import { AgentProblem } from "./system.ts";
import { agentUnit, portsUnit } from "./units.ts";

/** The program that the image of the system brings. */
const programOfSystem = "/usr/lib/snakeden/snakeden";
const unitFolder = "/etc/systemd/system";
/** Where the shell of a person looks for programs on Debian. */
const link = "/usr/local/bin/snakeden";
/** Part of SnakeDen's own system. It does nothing until the program is there. */
const service = "snakeden-agent.service";
const trialService = "snakeden-agent-trial.service";
const portsService = "snakeden-ports.service";
export const runtimeFolder = "/run/snakeden";
const statusPath = join(runtimeFolder, "status.json");
/** The service ends with it when starting it again can't help. */
export const cannotRun = 78;

/** How to start and stop the agent on a machine. */
export type ServiceControl = {
  stop(): Promise<void>;
  restart(): Promise<void>;
  /** Puts the program in its place and starts it, now and after every start of the machine. */
  install(): Promise<void>;
  isRunning(): Promise<boolean>;
  /** Afterwards, the machine is as it was before it joined, except for its apps. */
  removeProgram(): Promise<void>;
};

/** It's enabled too, so that a restart of the machine doesn't end the trial. */
const trialUnit = (version: number) => `[Unit]
Description=Bring the old SnakeDen program back when the new one can't connect

[Service]
ExecStart=${programBefore(programPath)} trial ${version}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;

async function call(...command: string[]): Promise<string> {
  // systemd gives a unit a minute and a half to stop.
  const { code, out, error } = await run(command, { timeoutMs: 3 * 60_000 });
  if (code !== 0) {
    throw new Error(`"${command.join(" ")}" failed: ${error.trim()}`);
  }
  return out.trim();
}
const systemctl = (...options: string[]) => call("systemctl", ...options);

async function isRunning(unit: string): Promise<boolean> {
  const state = await systemctl(
    "show",
    "--property=ActiveState",
    "--value",
    unit,
  );
  return state !== "inactive" && state !== "failed";
}

export const restartMachine = async () => void (await systemctl("reboot"));
async function restartService(): Promise<void> {
  // What it says is about the process before.
  rmSync(statusPath, { force: true });
  await systemctl("restart", service);
}

const jobUnit = (id: string) => `snakeden-job-${id}.service`;
export const jobRunner: JobRunner = {
  async start(id) {
    await call(
      "systemd-run",
      `--unit=${jobUnit(id)}`,
      "--description=SnakeDen changes this machine",
      "--collect",
      "--no-block",
      "--quiet",
      programPath,
      "job",
      id,
    );
  },
  isRunning: (id) => isRunning(jobUnit(id)),
};

/** Puts the program where the service expects it. */
function placeProgram(): void {
  mkdirSync(dirname(programPath), { recursive: true });
  chmodSync(dirname(programPath), 0o700);
  // Otherwise this is Bun itself, which runs the source code.
  if (Bun.isStandaloneExecutable && process.execPath !== programPath) {
    const draft = `${programPath}.new`;
    copyFileSync(process.execPath, draft);
    chmodSync(draft, 0o700);
    renameSync(draft, programPath);
  }
}

/** Someone puts another program here by hand, so the one before must not come back. */
async function endTrial(): Promise<void> {
  if (!existsSync(join(unitFolder, trialService))) return;
  await systemctl("disable", "--now", "--quiet", trialService);
  rmSync(join(unitFolder, trialService), { force: true });
  await systemctl("daemon-reload");
}

const writtenUnits = { [service]: agentUnit, [portsService]: portsUnit };

/** Debian has none of what the image brings. */
async function writeUnits(): Promise<void> {
  for (const [name, text] of Object.entries(writtenUnits)) {
    writeSafely(join(unitFolder, name), text, 0o644);
  }
  await systemctl("daemon-reload");
  await systemctl("enable", "--quiet", ...Object.keys(writtenUnits));
  rmSync(link, { force: true });
  symlinkSync(programPath, link);
}

export const systemdService = (kind: HostKind | undefined): ServiceControl => ({
  stop: async () => void (await systemctl("stop", service).catch(() => {})),
  restart: restartService,
  async install() {
    placeProgram();
    await endTrial();
    if (kind === "debian") await writeUnits();
    await restartService();
  },
  isRunning: () => isRunning(service),
  async removeProgram() {
    await endTrial();
    // It came with the system then, and the machine needs it to join again.
    if (existsSync(programOfSystem)) return;
    if (kind === "debian") {
      // The other one stays, because the apps go on and their ports have to stay closed.
      await systemctl("disable", "--quiet", service);
      rmSync(join(unitFolder, service), { force: true });
      await systemctl("daemon-reload");
      rmSync(link, { force: true });
    }
    // The folder belongs to the system, which has marked it as a place for programs.
    const folder = dirname(programPath);
    for (const name of readdirSync(folder)) rmSync(join(folder, name));
  },
});

/** Ends the service, and deletes the program and the keys. Goes on when a part fails, and says whether all went well. */
export async function leave(
  store: Store,
  access: Access,
  control: ServiceControl,
): Promise<boolean> {
  let complete = true;
  const attempt = async (what: string, action: () => unknown) => {
    try {
      await action();
    } catch (error) {
      complete = false;
      console.error(`Couldn't ${what}:`, error);
    }
  };
  await attempt("stop the service", () => control.stop());
  await attempt("delete the program", () => control.removeProgram());
  await attempt("delete the passwords", () => {
    access.forget();
    Registries.signOut({ layout: layoutOf(dataFolder), home: "/root" });
  });
  await attempt("delete the keys", () => store.forget());
  return complete;
}

// Another process, also of another version, reads from this file how the service is doing.

const parseStatus = object({
  version: whole(1),
  connected: flag,
  address: optional(text(300)),
  /** Whether the den at home has answered. Missing without one. */
  homeConnected: optional(flag),
});
export type Status = ReturnType<typeof parseStatus>;

export const readStatus = () => readJson(statusPath, parseStatus);
export const writeStatus = (status: Status) =>
  writeSafely(statusPath, JSON.stringify(status));

/** Waits until the den has answered the service. Returns the address. */
export async function waitForConnection(
  waitMs: number,
): Promise<string | undefined> {
  const end = performance.now() + waitMs;
  for (;;) {
    const status = readStatus();
    if (status?.connected) return status.address;
    if (performance.now() > end) return undefined;
    await sleep(500);
  }
}

export const trial: Trial = {
  async begin(version) {
    writeSafely(join(unitFolder, trialService), trialUnit(version), 0o644);
    await systemctl("daemon-reload");
    await systemctl("enable", "--now", "--quiet", trialService);
  },
  async end() {
    const longest = performance.now() + trialMs * 2;
    while (await isRunning(trialService).catch(() => true)) {
      if (performance.now() > longest) {
        throw new AgentProblem(
          "Couldn't find out if the new version works. Restart this machine.",
        );
      }
      await sleep(1000);
    }
    // Going back makes both the same file.
    const { ino } = statSync(programPath);
    return ino !== statSync(programBefore(programPath)).ino;
  },
  restartService,
};

/** Runs as the trial service, from the old program. */
export async function runTrial(version: number): Promise<boolean> {
  const connected = await watchTrial({
    path: programPath,
    hasConnected: async () => {
      const status = readStatus();
      return status?.version === version && status.connected;
    },
    restartService,
  });
  console.log(
    connected
      ? `Version ${version} has connected.`
      : `Version ${version} couldn't connect, so the old one is back.`,
  );
  await systemctl("disable", "--quiet", trialService);
  rmSync(join(unitFolder, trialService), { force: true });
  await systemctl("daemon-reload");
  return connected;
}
