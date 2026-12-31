import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { UpdatesReport } from "./protocol.ts";

type Update = NonNullable<UpdatesReport["history"]>[number];
type Package = Update["packages"][number];

/** Debian installs one update in several parts, a few seconds after each other. */
const pauseMs = 2 * 60_000;
/** What travels to the den with each report. */
const mostUpdates = 10;
const mostPackages = 200;
const mostInAll = 500;

type Part = {
  /** As the file has it, in the time zone of the machine. */
  start: string;
  end?: string;
  command: string;
  error?: string;
  packages: Package[];
  isUpdate: boolean;
};

/** Reads what apt has written down about the updates of this machine, whoever has installed them. */
export function updateHistory(root = "/", now = Date.now) {
  const folder = join(root, "var/log/apt");
  let latest: { of: string; parts: Part[] } | undefined;

  function readParts(): Part[] {
    // Debian begins a new file each month.
    const paths = ["history.log.1.gz", "history.log"].map((name) =>
      join(folder, name),
    );
    const of = paths
      .map((path) => {
        const found = statSync(path, { throwIfNoEntry: false });
        return found && `${found.mtimeMs} ${found.size}`;
      })
      .join();
    if (latest?.of !== of) {
      latest = { of, parts: paths.flatMap((path) => partsIn(read(path))) };
    }
    return latest.parts;
  }

  /** The newest updates that are over, oldest first. */
  return (): Update[] => {
    const updates = joined(readParts())
      .filter(
        (parts, index, all) => index < all.length - 1 || isOver(parts, now()),
      )
      .filter((parts) => parts.some(({ isUpdate }) => isUpdate))
      .slice(-mostUpdates)
      .map(describe);
    let left = mostInAll;
    return updates
      .toReversed()
      .map((one) => {
        const packages = one.packages.slice(0, Math.max(left, 0));
        left -= packages.length;
        return { ...one, packages };
      })
      .toReversed();
  };
}

function read(path: string): string {
  try {
    const content = readFileSync(path);
    return (path.endsWith(".gz") ? gunzipSync(content) : content).toString();
  } catch (error) {
    // A new machine has none, and one that has just begun a new month may be packing the old one.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`Couldn't read ${path}:`, error);
    }
    return "";
  }
}

const partsIn = (text: string): Part[] =>
  text.split(/\n\s*\n/).flatMap((block) => {
    const fields = new Map(
      block.split("\n").flatMap((line) => {
        const [, name, value] = /^([A-Z][A-Za-z-]*): (.*)$/.exec(line) ?? [];
        return name ? [[name, value!] as const] : [];
      }),
    );
    const start = fields.get("Start-Date");
    if (!start || Number.isNaN(timeOf(start))) return [];
    const list = (name: string, read: (versions: string[]) => object) =>
      packagesIn(fields.get(name) ?? "").map(({ name, versions }) => ({
        name,
        ...read(versions),
      }));
    const change = ([from, to]: string[]) => ({ from, to });
    const changed = [...list("Upgrade", change), ...list("Downgrade", change)];
    return [
      {
        start,
        end: fields.get("End-Date"),
        command: fields.get("Commandline") ?? "",
        error: fields.get("Error"),
        packages: [
          ...changed,
          ...list("Install", ([to]) => ({ to })),
          ...["Remove", "Purge"].flatMap((name) =>
            list(name, ([from]) => ({ from })),
          ),
        ],
        isUpdate: changed.length > 0,
      },
    ];
  });

/** Such as "libc6:amd64 (2.41-12, 2.41-13), linux-image-6.12.74:amd64 (6.12.74-1, automatic)". */
const packagesIn = (text: string) =>
  [...text.matchAll(/([^\s,]+) \(([^)]*)\)/g)].map(([, name, inside]) => ({
    name: name!.replace(/:(amd64|arm64|all)$/, "").slice(0, 100),
    versions: inside!
      .split(", ")
      .filter((one) => one !== "automatic")
      .map((one) => one.slice(0, 100)),
  }));

/** "2026-12-09  06:58:57", in the time zone of the machine. */
const timeOf = (text: string) => Date.parse(text.trim().replace(/\s+/, "T"));
const endOf = ({ start, end }: Part) => timeOf(end ?? start) || timeOf(start);

/** Puts the parts of the same update together. */
function joined(parts: Part[]): Part[][] {
  const updates: Part[][] = [];
  for (const part of parts) {
    const last = updates.at(-1)?.at(-1);
    const isSame =
      last?.command === part.command &&
      Math.abs(timeOf(part.start) - endOf(last)) < pauseMs;
    if (isSame) updates.at(-1)!.push(part);
    else updates.push([part]);
  }
  return updates;
}

/** Whether nothing more can come. A later update proves that too, also after a power failure. */
function isOver(parts: Part[], now: number): boolean {
  const last = parts.at(-1)!;
  if (!last.end) return false;
  return isOwn(last) || Math.abs(now - endOf(last)) > pauseMs;
}

/** SnakeDen installs all of it with one command, which has this option. */
const isOwn = ({ command }: Part) =>
  command.includes("APT::Get::AutomaticRemove=false");

function describe(parts: Part[]): Update {
  const first = parts[0]!;
  const packages = parts.flatMap((part) => part.packages);
  const hasFailed = parts.some(({ end, error }) => !end || error);
  return {
    id: createHash("sha256")
      .update(`${first.start} ${first.command}`)
      .digest("hex"),
    startedAt: new Date(timeOf(first.start)).toISOString(),
    endedAt: new Date(endOf(parts.at(-1)!)).toISOString(),
    by: isOwn(first)
      ? "snakeden"
      : /\bunattended-upgrades?\b/.test(first.command)
        ? "debian"
        : "person",
    ...(hasFailed && { hasFailed }),
    packages: packages.slice(0, mostPackages),
    count: packages.length,
  };
}
