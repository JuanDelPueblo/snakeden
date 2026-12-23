import { readFileSync, readlinkSync } from "node:fs";

/** Whether a file system is mounted exactly there. */
export function isMountPoint(path: string): boolean {
  return readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .some((line) => {
      // Spaces and such are written as their number, for example "\040".
      const place = line
        .split(" ")[4]
        ?.replace(/\\([0-7]{3})/g, (_, code: string) =>
          String.fromCharCode(Number.parseInt(code, 8)),
        );
      return place === path;
    });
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
