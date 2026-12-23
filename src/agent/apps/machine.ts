import { readFileSync, readlinkSync, realpathSync } from "node:fs";

/** Where file systems are mounted. */
export const mountPoints = (): string[] =>
  readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) =>
      // Spaces and such are written as their number, for example "\040".
      line
        .split(" ")[4]!
        .replace(/\\([0-7]{3})/g, (_, code: string) =>
          String.fromCharCode(Number.parseInt(code, 8)),
        ),
    );

/** Whether a file system is mounted exactly there. The path may lead over links, as /mnt does. */
export const isMountPoint = (path: string) =>
  mountPoints().includes(realPathOf(path));

/** Without links. A path that leads to nothing stays as it is. */
export function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The number of the group that may use the graphics card, when the machine has it. */
export function renderGroupOf(file = "/etc/group"): string | undefined {
  try {
    return /^render:[^:]*:(\d+):/m.exec(readFileSync(file, "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

/** For example "Europe/Vienna". */
export function timeZoneOf(file = "/etc/localtime"): string {
  try {
    const [, zone] = readlinkSync(file).split("/zoneinfo/");
    return zone || "Etc/UTC";
  } catch {
    return "Etc/UTC";
  }
}
