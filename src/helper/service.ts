import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { sleep } from "./connection.ts";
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
import { readJson, type Store, writeSafely } from "./store.ts";
import { HelperProblem } from "./system.ts";

const unitFolder = "/etc/systemd/system";
const service = "snakeden-helper.service";
/** An image of a whole system can bring the unit itself. That one stays, and does nothing without the program. */
const isInSystem = () =>
  ["/usr/lib/systemd/system", "/lib/systemd/system"].some((folder) =>
    existsSync(join(folder, service)),
  );
const trialService = "snakeden-helper-trial.service";
const link = "/usr/local/bin/snakeden-helper";
const statusPath = "/run/snakeden/status.json";
/** The service ends with it when starting it again can't help. */
export const cannotRun = 78;

/**
 * The service runs as root and may start other units, so no sandbox could hold an attacker. What is taken
 * away here only limits mistakes. Options that mount folders anew, such as ProtectSystem, are left out on
 * purpose: the service would then report read-only disks that nobody else sees. The same goes for
 * PrivateDevices and ProtectClock, which would hide the disks from smartctl.
 */
const serviceUnit = `[Unit]
Description=SnakeDen on this machine
Documentation=https://github.com/JuanDelPueblo/snakeden
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
ExecStart=${programPath} run
Restart=always
RestartSec=5
RestartPreventExitStatus=${cannotRun}
RuntimeDirectory=snakeden
RuntimeDirectoryMode=0700
UMask=0077
LockPersonality=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
SystemCallArchitectures=native
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
CapabilityBoundingSet=~CAP_SYS_MODULE CAP_SYS_BOOT CAP_SYS_TIME CAP_NET_RAW CAP_MKNOD

[Install]
WantedBy=multi-user.target
`;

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

export const hasSystemd = () => existsSync("/run/systemd/system");
export const restartMachine = async () => void (await systemctl("reboot"));
export async function restartService(): Promise<void> {
  // What it says is about the process before.
  rmSync(statusPath, { force: true });
  await systemctl("restart", service);
}
export const stopService = async () =>
  void (await systemctl("stop", service).catch(() => {}));
export const serviceIsRunning = () => isRunning(service);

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

/** Puts the program where the service expects it. False when it can't be called by its name. */
export function placeProgram(): boolean {
  mkdirSync(dirname(programPath), { recursive: true });
  chmodSync(dirname(programPath), 0o700);
  // Otherwise this is Bun itself, which runs the source code.
  if (Bun.isStandaloneExecutable && process.execPath !== programPath) {
    const draft = `${programPath}.new`;
    copyFileSync(process.execPath, draft);
    chmodSync(draft, 0o700);
    renameSync(draft, programPath);
  }
  try {
    const old = lstatSync(link, { throwIfNoEntry: false });
    if (old && !old.isSymbolicLink()) return false;
    rmSync(link, { force: true });
    symlinkSync(programPath, link);
    return true;
  } catch {
    // On a system that is one image, /usr can't be changed.
    return false;
  }
}

/** Someone puts another program here by hand, so the one before must not come back. */
async function endTrial(): Promise<void> {
  if (!existsSync(join(unitFolder, trialService))) return;
  await systemctl("disable", "--now", "--quiet", trialService);
  rmSync(join(unitFolder, trialService), { force: true });
}

/** Starts the service, now and after every start of the machine. */
export async function installService(): Promise<void> {
  await endTrial();
  if (!isInSystem()) {
    writeSafely(join(unitFolder, service), serviceUnit, 0o644);
    await systemctl("daemon-reload");
    await systemctl("enable", "--quiet", service);
  }
  await restartService();
}

/** Removes the service, the program and the keys. Goes on when a part fails, and says whether all went well. */
export async function leave(store: Store): Promise<boolean> {
  let complete = true;
  const attempt = async (what: string, action: () => unknown) => {
    try {
      await action();
    } catch (error) {
      complete = false;
      console.error(`Couldn't ${what}:`, error);
    }
  };
  for (const unit of [service, trialService]) {
    if (existsSync(join(unitFolder, unit))) {
      await attempt(`stop ${unit}`, () =>
        systemctl("disable", "--now", "--quiet", unit),
      );
    }
  }
  if (isInSystem()) {
    await attempt(`stop ${service}`, () => systemctl("stop", service));
  }
  for (const unit of [service, trialService]) {
    await attempt(`delete ${unit}`, () =>
      rmSync(join(unitFolder, unit), { force: true }),
    );
  }
  await attempt("reload systemd", () => systemctl("daemon-reload"));
  await attempt("delete the program", () => {
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
      rmSync(link);
    }
    rmSync(dirname(programPath), { recursive: true, force: true });
  });
  await attempt("delete the keys", () => store.forget());
  return complete;
}

// Another process, also of another version, reads from this file how the service is doing.

const parseStatus = object({
  version: whole(1),
  connected: flag,
  address: optional(text(300)),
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
        throw new HelperProblem(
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
