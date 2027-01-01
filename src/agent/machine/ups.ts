import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import {
  header,
  isAsWanted,
  isFree,
  isOurs,
  type Paths,
  putFile,
  readOptional,
  removeFile,
} from "./files.ts";
import type { Memory } from "./memory.ts";
import { ask, lines, Service } from "./programs.ts";
import type { Findings, UpsState } from "./types.ts";

/** The parts of NUT in the packages of AlmaLinux and Debian: drivers, what they say, and who acts on it. */
const units = [
  "nut-driver-enumerator.path",
  "nut-driver.target",
  "nut-server.service",
  "nut-monitor.service",
  "nut.target",
];

/** Makes a service for each UPS in ups.conf. */
const enumerator = "nut-driver-enumerator.service";

export type UpsPrograms = {
  /** Finds almost every UPS with a USB cable. */
  driver: string[];
  monitor: string;
  scheduler: string;
  shutdown: string;
  /** Where NUT keeps what it knows for now. */
  folder: string;
};
const systemPrograms: UpsPrograms = {
  driver: ["driver = usbhid-ups", "port = auto"],
  monitor: "/usr/sbin/upsmon",
  scheduler: "/usr/sbin/upssched",
  shutdown: "/usr/bin/systemctl poweroff",
  folder: "/run/nut",
};

/** The files of NUT, by name. */
export function upsFiles(
  shutdownAfter: number,
  password: string,
  programs = systemPrograms,
): Record<string, string> {
  const { driver, monitor, scheduler, shutdown, folder } = programs;
  const files: Record<string, string[]> = {
    "nut.conf": ["MODE=standalone"],
    // Three attempts, because some need a moment after the machine starts.
    "ups.conf": [
      "maxretry = 3",
      "",
      "[ups]",
      ...driver.map((one) => `  ${one}`),
    ],
    "upsd.conf": ["LISTEN 127.0.0.1 3493"],
    "upsd.users": [
      "[snakeden]",
      `  password = ${password}`,
      "  upsmon primary",
    ],
    "upsmon.conf": [
      `MONITOR ups@localhost 1 snakeden ${password} primary`,
      "MINSUPPLIES 1",
      `SHUTDOWNCMD "${shutdown}"`,
      `NOTIFYCMD ${scheduler}`,
      "NOTIFYFLAG ONLINE SYSLOG+EXEC",
      "NOTIFYFLAG ONBATT SYSLOG+EXEC",
      "POLLFREQ 5",
      "POLLFREQALERT 5",
      "HOSTSYNC 15",
      // A UPS that falls silent while it runs on battery counts as empty.
      "DEADTIME 15",
      "FINALDELAY 5",
      // With this file, the last thing that the system does is to tell the UPS to cut the power. The UPS
      // gives it again when the outlet has some, and that starts the machine. SELinux knows this place,
      // and upsmon deletes the file when it starts.
      'POWERDOWNFLAG "/etc/killpower"',
    ],
    "upssched.conf": [
      // The name of the timer comes last, so this becomes "upsmon -c fsd", which shuts down like a low battery.
      `CMDSCRIPT "${monitor} -c"`,
      `PIPEFN ${folder}/snakeden.pipe`,
      `LOCKFN ${folder}/snakeden.lock`,
      `AT ONBATT * START-TIMER fsd ${shutdownAfter}`,
      "AT ONLINE * CANCEL-TIMER fsd",
    ],
  };
  return Object.fromEntries(
    Object.entries(files).map(([name, content]) => [
      name,
      `${header}${content.join("\n")}\n`,
    ]),
  );
}

export async function lookAtUps(
  { ups }: Pick<Machine, "ups">,
  run: Run,
  memory: Memory,
  paths: Paths,
): Promise<Findings> {
  const found: Findings = { changes: [], problems: [] };
  const folder = join(paths.etc, paths.ups);
  const names = Object.keys(upsFiles(1, ""));
  const wasOurs = names.some((name) =>
    isOurs(readOptional(join(folder, name)) ?? ""),
  );
  if (!ups && !wasOurs) return found;
  const service = new Service(run, units, "the UPS", [enumerator]);
  const enumerate = new Service(run, [enumerator], "the UPS");

  if (!ups) {
    found.changes.push({
      title: "Don't look after the UPS anymore",
      make: async () => {
        await service.turnOff();
        for (const name of names) {
          const path = join(folder, name);
          if (!isOurs(readOptional(path) ?? "")) continue;
          const before = readOptional(join(paths.untouched, paths.ups, name));
          if (before === undefined) removeFile(path);
          else putFile({ path, content: before, mode: 0o640 });
        }
        // There is none any more, so its service goes away.
        await enumerate.restart();
      },
    });
    return found;
  }

  const taken = names.find((name) => !isFree(join(folder, name), paths));
  if (taken) {
    found.problems.push(
      `Somebody has written ${join(folder, taken)}. Move that file away, so that SnakeDen can write it.`,
    );
    return found;
  }
  const account = await ask(run, ["getent", "passwd", "nut"]);
  if (!existsSync(folder) || !account) {
    found.problems.push(
      "This system can't look after a UPS, because NUT isn't installed.",
    );
    return found;
  }
  const filesWith = (password: string) =>
    Object.entries(upsFiles(ups.shutdownAfter, password)).map(
      ([name, content]) => ({
        path: join(folder, name),
        content,
        mode: 0o640,
        group: Number(account.split(":")[3]),
      }),
    );
  const { upsPassword } = memory.read();
  const isRight =
    upsPassword !== undefined && filesWith(upsPassword).every(isAsWanted);
  if (isRight && !memory.isUnfinished("ups") && (await service.isOn())) {
    return found;
  }
  found.changes.push({
    title: wasOurs ? "Change what the UPS does" : "Look after the UPS",
    details: [
      `The machine shuts down after ${ups.shutdownAfter} seconds without power, or earlier when the battery is low.`,
    ],
    exact: upsFiles(ups.shutdownAfter, ""),
    make: () =>
      memory.finish("ups", async () => {
        const password =
          memory.read().upsPassword ?? randomBytes(24).toString("base64url");
        memory.update({ upsPassword: password });
        filesWith(password).forEach(putFile);
        await service.turnOn();
        await enumerate.restart();
        // It takes the drivers and all others along. They read their files only at their start.
        await new Service(run, ["nut.target"], "the UPS").restart();
      }),
  });
  return found;
}

export async function readUps(run: Run): Promise<UpsState> {
  const nothing: UpsState = {
    power: "unknown",
    isLow: false,
    needsNewBattery: false,
    problem: "The UPS doesn't answer. Check its USB cable.",
  };
  const out = await ask(run, ["upsc", "ups@localhost"], { timeoutMs: 10_000 });
  return out ? translateUps(out) : nothing;
}

/** What upsc says: one value in each line, such as "battery.charge: 100". */
export function translateUps(out: string): UpsState {
  const values = new Map(
    lines(out).map((line) => {
      const at = line.indexOf(": ");
      return [line.slice(0, at), line.slice(at + 2).trim()];
    }),
  );
  const number = (name: string) => {
    const value = Number.parseFloat(values.get(name) ?? "");
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const status = (values.get("ups.status") ?? "").split(" ");
  const maker = values.get("device.mfr") ?? values.get("ups.mfr") ?? "";
  const model = values.get("device.model") ?? values.get("ups.model") ?? "";
  const name = (model.startsWith(maker) ? model : `${maker} ${model}`).trim();
  const charge = number("battery.charge");
  const runtimeSeconds = number("battery.runtime");
  const load = number("ups.load");
  return {
    ...(name && { name }),
    power: status.includes("OB")
      ? "battery"
      : status.includes("OL")
        ? "outlet"
        : "unknown",
    isLow: status.includes("LB"),
    needsNewBattery: status.includes("RB"),
    ...(charge !== undefined && { charge }),
    ...(runtimeSeconds !== undefined && { runtimeSeconds }),
    ...(load !== undefined && { load }),
  };
}
