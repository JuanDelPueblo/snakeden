import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Report } from "./protocol.ts";

/**
 * What the agent runs on. On its own image, it looks after the whole machine. Elsewhere it only runs apps,
 * and the system that is there looks after everything else.
 */
export type HostKind = "image" | NonNullable<Report["host"]>;

/** Where the container of the agent sees the folder /etc of the machine. */
const etcOfHost = "/host/etc";

export const etcOf = (kind: HostKind | undefined) =>
  kind === "container" ? etcOfHost : "/etc";

/** Undefined on a system that SnakeDen can't run on. */
export function hostKind(
  root = "/",
  environment: Record<string, string | undefined> = process.env,
): HostKind | undefined {
  const has = (path: string) => existsSync(join(root, path));
  if (has("run/ostree-booted") && has("usr/share/snakeden/release")) {
    return "image";
  }
  // The image of the container says so.
  if (environment.SNAKEDEN_HOST === "container") return "container";
  // An update of TrueNAS would take away what is installed next to it.
  if (isTrueNas(join(root, "etc"))) return undefined;
  return has("run/systemd/system") && has("etc/debian_version")
    ? "debian"
    : undefined;
}

/** Says "Debian" in os-release, and has only its own version in this file. */
const trueNasVersion = (etc: string) =>
  /^(?:TrueNAS\D*)?(\d\d\.\d\d(?:[.-][\w.-]+)?)$/m.exec(
    readOptional(join(etc, "version")) ?? "",
  )?.[1];
const isTrueNas = (etc: string) => trueNasVersion(etc) !== undefined;

/** What os-release says, or the name of the system that only looks like Debian there. */
export function releaseOf(etc: string): string {
  const version = trueNasVersion(etc);
  if (version) return `PRETTY_NAME="TrueNAS ${version}"`;
  return readOptional(join(etc, "os-release")) ?? "";
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
