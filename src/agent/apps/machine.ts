import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";

/** Where file systems are mounted, as a process sees it. */
export const mountPoints = (process: number | "self" = "self"): string[] =>
  readFileSync(`/proc/${process}/mountinfo`, "utf8")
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

/** The same for the machine around a container, which doesn't see these places itself. */
export const isMountPointOfHost = (path: string) =>
  mountPoints(1).includes(path);

/** Without links. A path that leads to nothing stays as it is. */
export function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The image uses nss-altfiles for system groups, after local overrides in /etc. */
export function renderGroupOf(...files: string[]): string | undefined {
  if (!files.length) files = ["/etc/group", "/usr/lib/group"];
  for (const file of files) {
    try {
      const group = /^render:[^:]*:(\d+):/m.exec(readFileSync(file, "utf8"));
      if (group) return group[1];
    } catch {
      // The local group file or the image's group file may be absent.
    }
  }
  return undefined;
}

/** What every Compose file can use, besides the folders of its app. */
export function variablesOf(
  machine: string,
  etc = "/etc",
): Record<string, string> {
  const renderGroup = renderGroupOf(join(etc, "group"), "/usr/lib/group");
  return {
    TZ: timeZoneOf(join(etc, "localtime")),
    MACHINE: machine,
    ...(renderGroup !== undefined && { RENDER_GROUP: renderGroup }),
  };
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
