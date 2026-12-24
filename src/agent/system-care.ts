import { sleep } from "./connection.ts";
import type { UpdatesReport } from "./protocol.ts";
import { AgentProblem, type Step, type SystemUpdater } from "./system.ts";

const minute = 60_000;
const hour = 60 * minute;

/** Downloads of new versions. They end when something else needs the machine for itself. */
export class Downloads {
  private isHeld = false;
  private ending: AbortController | undefined;
  private running: Promise<unknown> = Promise.resolve();

  constructor(private readonly updater: Pick<SystemUpdater, "download">) {}

  async run({ seen }: { seen: string }, step: Step): Promise<void> {
    if (this.isHeld) throw new AgentProblem(wasStopped);
    if (this.ending) {
      throw new AgentProblem("The new version is being downloaded already.");
    }
    const ending = new AbortController();
    this.ending = ending;
    const download = this.updater.download(seen, step, ending.signal);
    this.running = download.catch(() => {});
    try {
      await download;
    } catch (error) {
      throw ending.signal.aborted ? new AgentProblem(wasStopped) : error;
    } finally {
      this.ending = undefined;
    }
  }

  /** The answer lets them begin again. */
  async hold(): Promise<() => void> {
    this.isHeld = true;
    this.ending?.abort();
    await this.running;
    return () => (this.isHeld = false);
  }
}

const wasStopped =
  "Stopped, because something else needed the machine. The download begins again at night.";

export type SystemCareOptions = {
  updater: Pick<SystemUpdater, "triedAt" | "findUpdates" | "lostDownload">;
  /** Looks for updates, and tells the den what it found. */
  look(): Promise<void>;
  download(seen: string): Promise<void>;
  now?: () => Date;
  /** So that not all machines ask at the same moment, in minutes after two. */
  delay?: number;
  roundMs?: number;
};

/** Looks for updates each night, and downloads them. It never restarts the machine. */
export async function careForSystem(
  options: SystemCareOptions,
  signal: AbortSignal,
): Promise<void> {
  const { updater, look, download, roundMs = 10 * minute } = options;
  const { now = () => new Date() } = options;
  const { delay = Math.random() * 120 } = options;
  let lastNight = "";
  /** When it last got something again that a restart had thrown away. */
  let againAt = -Infinity;

  async function round() {
    const time = now();
    const minutes = time.getHours() * 60 + time.getMinutes() - 2 * 60 - delay;
    const isNight = minutes >= 0 && minutes < 60;
    const tonight = time.toDateString();
    const tried = updater.triedAt();
    const age = tried ? Math.abs(time.getTime() - Date.parse(tried)) : Infinity;
    // Some machines are off at night, or their clock was wrong.
    const isLate = tried !== undefined && age > 36 * hour;
    if (tried && !isLate && !(isNight && lastNight !== tonight)) {
      if (Math.abs(time.getTime() - againAt) < hour) return;
      const lost = await updater.lostDownload();
      if (!lost) return;
      againAt = time.getTime();
      await download(lost);
      return;
    }
    if (isNight) lastNight = tonight;
    await look();
    // A new machine looks at once, and waits for the night with the rest.
    if (!isNight && !isLate) return;
    const found = await updater.findUpdates(false);
    if (shouldDownload(found)) await download(found.available!.id);
  }

  while (!signal.aborted) {
    await round().catch((error) =>
      console.error("Couldn't look after the system:", error),
    );
    await sleep(roundMs, signal);
  }
}

const shouldDownload = ({ available, pausedAt }: UpdatesReport) =>
  available !== undefined &&
  !available.isDownloaded &&
  !available.failedBefore &&
  pausedAt === undefined;
