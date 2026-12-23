import type { Run } from "../run.ts";
import type { Memory } from "./memory.ts";
import { lines } from "./programs.ts";
import type { News } from "./types.ts";

const mostLines = 2000;

type Entry = {
  __CURSOR?: string;
  __REALTIME_TIMESTAMP?: string;
  SYSLOG_IDENTIFIER?: string;
  MESSAGE?: unknown;
};

/**
 * What the event daemon of ZFS and smartd have written to the journal since the last time. They see
 * things the moment they happen, such as a disk that is gone for a second.
 */
export async function readNews(run: Run, memory: Memory): Promise<Fresh> {
  const { cursor } = memory.read();
  const { code, out } = await run(
    [
      ...["journalctl", "--output=json", "--no-pager", "--quiet"],
      ...["--identifier=zed", "--identifier=smartd", `--lines=${mostLines}`],
      cursor ? `--after-cursor=${cursor}` : "--since=-24h",
    ],
    { timeoutMs: 30_000 },
  );
  if (code !== 0) {
    // The journal was deleted, and doesn't know the place any more.
    return { news: [], cursor: undefined };
  }
  const entries = lines(out).map((line) => JSON.parse(line) as Entry);
  const news = entries.flatMap((entry) => translate(entry) ?? []);
  // Damage in one place is reported for every block.
  const all = new Map(news.map((one) => [`${one.name} ${one.text}`, one]));
  return {
    news: [...all.values()].toReversed(),
    cursor: entries.at(-1)?.__CURSOR ?? cursor,
  };
}

/** What is new, newest first, and the place in the journal to go on from. */
type Fresh = { news: News[]; cursor: string | undefined };

const mostNews = 100;
const keptMs = 24 * 60 * 60_000;

/**
 * Reads what is new, and remembers all of the last day. Both go to the disk together, or a restart could
 * lose the only sign of a disk that is about to fail.
 */
export async function keepNews(
  run: Run,
  memory: Memory,
  now: Date,
): Promise<News[]> {
  const { cursor: before, news: old = [] } = memory.read();
  const { news: fresh, cursor } = await readNews(run, memory);
  const isSame = (a: News, b: News) => a.name === b.name && a.text === b.text;
  const news = [...fresh, ...(old as News[])]
    .filter(({ at }) => Math.abs(now.getTime() - Date.parse(at)) < keptMs)
    // Something that comes every minute must not push out what was said once.
    .filter((one, i, all) => all.findIndex((two) => isSame(one, two)) === i)
    .slice(0, mostNews);
  if (cursor !== before || news.length !== old.length) {
    memory.update({ cursor, news });
  }
  return news;
}

/** What was known before the start, so that no alert goes away because the agent begins anew. */
export function rememberedNews(memory: Memory): News[] {
  try {
    return (memory.read().news ?? []) as News[];
  } catch {
    // It's damaged, and whoever needs the rest of it says so.
    return [];
  }
}

function translate(entry: Entry): News | undefined {
  const { MESSAGE: message, SYSLOG_IDENTIFIER: program } = entry;
  // Anything that isn't plain text comes as a list of numbers.
  if (typeof message !== "string") return undefined;
  const found = program === "zed" ? aboutPool(message) : aboutDisk(message);
  if (!found) return undefined;
  const at = new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000);
  return { at: at.toISOString(), ...found };
}

type Found = Omit<News, "at">;

/** Such as: eid=12 class=checksum pool='tank' vdev=sda1 algorithm=fletcher4 size=4096 */
function aboutPool(message: string): Found | undefined {
  const value = (key: string) =>
    new RegExp(`(?:^| )${key}=(?:'([^']*)'|(\\S+))`)
      .exec(message)
      ?.slice(1)
      .find((one) => one !== undefined);
  const name = value("pool");
  const kind = value("class");
  if (!name || !kind) return undefined;
  const disk = value("vdev");
  const on = disk ? ` on ${disk}` : "";
  const state = value("vdev_state");
  const say = (text: string, isUrgent = false): Found => ({
    ...{ about: "pool", name, text, isUrgent },
  });
  const good = (text: string): Found => ({ ...say(text), isGood: true });
  switch (kind) {
    case "checksum":
      return say(`Found damaged data${on}`);
    case "io":
      return say(`Couldn't read or write${on}`);
    case "delay":
    case "deadman":
      return say(`Waited very long for a disk${disk ? `, ${disk}` : ""}`);
    case "data":
      return say("Lost data that no other disk has", true);
    case "io_failure":
      return say("Stopped, because too many disks are gone", true);
    case "statechange":
      if (state === "ONLINE") return good(`${disk ?? "A disk"} works again`);
      return state && disk
        ? say(`${disk} doesn't work any more (${state.toLowerCase()})`, true)
        : undefined;
    case "removed":
      return say(`${disk ?? "A disk"} was taken out`, true);
    case "resilver_start":
      return say("Began to rebuild a disk");
    case "resilver_finish":
      return good("Finished rebuilding a disk");
    case "scrub_start":
      return say("Began to check all data");
    case "scrub_finish":
      return say("Finished checking all data");
    default:
      return undefined;
  }
}

/** Such as: Device: /dev/sda [SAT], 8 Currently unreadable (pending) sectors (changed +8) */
function aboutDisk(message: string): Found | undefined {
  const [, name, text] =
    /^Device: \/dev\/([^\s,]+)(?: \[[^\]]+\])?, (.*)$/.exec(message) ?? [];
  if (!name || !text) return undefined;
  const say = (words: string, isUrgent = false): Found => ({
    ...{ about: "disk", name, text: words, isUrgent },
  });
  const count = /^\d+/.exec(text)?.[0];
  if (/FAILED SMART self-check|Prefailure Attribute.*FAIL/i.test(text)) {
    return say("Says that it's about to fail. Copy its data", true);
  }
  if (/Currently unreadable \(pending\) sectors/.test(text)) {
    return say(`Can't read ${count} sectors`, true);
  }
  if (/Offline uncorrectable sectors/.test(text)) {
    return say(`Has ${count} sectors that can't be repaired`, true);
  }
  if (/Self-Test Log error count increased/i.test(text)) {
    return say("Failed its own test", true);
  }
  if (/ATA error count increased/i.test(text)) return say("Had new errors");
  if (/Critical Warning/i.test(text)) {
    return say("Reports a critical problem", true);
  }
  if (/unable to open|removed|No such device/i.test(text)) {
    return say("Doesn't answer any more", true);
  }
  return undefined;
}
