import type { Types } from "komodo_client";
import { Problem } from "../../core/drivers.ts";
import type { LogLine } from "../../core/types.ts";
import { type Client, isPassing, plainText, requestProblem } from "./api.ts";
import type { KnownApp } from "./apps.ts";
import { sleep } from "./time.ts";

/** Komodo never gives more lines than this. */
const longestTail = 5000;
const usualTail = 200;

/** One place that Komodo can read a log from: a container, or a service in a swarm. */
type Source = {
  key: string;
  service: string;
  read: (tail: number) => Promise<Types.Log>;
};

type StampedLine = LogLine & { stamp: string };

/**
 * Follows an app's log. Komodo can't stream a log, it only gives the last lines of one. So this asks
 * again and again, and finds the new lines by Docker's timestamps, which count nanoseconds.
 *
 * It asks for each container by itself. Komodo can read a whole stack at once, but then Compose
 * mixes both outputs of all containers into one.
 */
export async function* followLogs(
  client: Client,
  /** Asked before every read, because an update of the app gives it new containers. */
  findApp: () => KnownApp,
  lines: number,
  signal: AbortSignal,
  /** Only tests change this. */
  pollEvery = 2000,
): AsyncGenerator<LogLine[]> {
  const readers = new Map<string, TailReader>();
  let failingSince = 0;
  for (let first = true; !signal.aborted; first = false) {
    const app = findApp();
    const reads = await untilAborted(
      Promise.allSettled(
        sourcesOf(client, app).map((source) => {
          let reader = readers.get(source.key);
          if (!reader) readers.set(source.key, (reader = new TailReader()));
          return reader.next(source, lines);
        }),
      ),
      signal,
    );
    if (!reads) return;

    // The others have moved on and won't give these lines again, so one failure can't discard them.
    const failure = reads.find((read) => read.status === "rejected");
    const batch = reads
      .flatMap((read) => (read.status === "fulfilled" ? read.value : []))
      .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
    if (batch.length > 0 || (first && !failure)) {
      yield (first ? batch.slice(-lines) : batch).map(
        ({ stamp: _, ...line }) => line,
      );
    }

    if (!failure) failingSince = 0;
    else {
      const error: unknown = failure.reason;
      failingSince ||= Date.now();
      if (first || !isPassing(error) || Date.now() - failingSince > 60_000) {
        throw requestProblem(error, `Couldn't load the logs of ${app.name}.`);
      }
    }
    await sleep(pollEvery, signal);
  }
}

function sourcesOf(client: Client, app: KnownApp): Source[] {
  if (!app.swarm) {
    return app.containers.map(({ name, service }) => ({
      key: name,
      service,
      read: (tail) =>
        client.read("GetContainerLog", {
          server: app.server,
          container: name,
          tail,
          timestamps: true,
        }),
    }));
  }
  if (app.source === "deployment") {
    const read = (tail: number) =>
      client.read("GetDeploymentLog", {
        deployment: app.komodoName,
        tail,
        timestamps: true,
      });
    return [{ key: app.komodoName, service: app.komodoName, read }];
  }
  return app.services.map(({ name }) => ({
    key: name,
    service: name,
    read: (tail) =>
      client.read("GetStackLog", {
        stack: app.komodoName,
        services: [name],
        tail,
        timestamps: true,
      }),
  }));
}

/** Remembers how far one log was read. */
export class TailReader {
  /** For each output the newest timestamp, and how many lines have exactly that one. */
  private seen: Record<LogLine["stream"], { stamp: string; count: number }> = {
    stdout: { stamp: "", count: 0 },
    stderr: { stamp: "", count: 0 },
  };
  private started = false;

  async next(source: Source, firstTail: number): Promise<StampedLine[]> {
    let tail = Math.min(this.started ? usualTail : firstTail, longestTail);
    for (;;) {
      const log = await source.read(tail);
      if (!log.success) return this.explainFailure(log);
      const read = parseLog(log, source.service);
      const fresh = this.freshLines(read);
      // If every line is new, some before them may be new as well.
      const mayMiss =
        this.started && fresh.length === read.length && read.length >= tail;
      if (mayMiss && tail < longestTail) {
        tail = Math.min(tail * 5, longestTail);
        continue;
      }
      this.remember(read);
      this.started = true;
      if (mayMiss) {
        fresh.unshift({
          stamp: fresh[0]!.stamp,
          service: source.service,
          stream: "stderr",
          text: "Some lines are missing here, because the app writes faster than they can be read.",
        });
      }
      return fresh;
    }
  }

  private freshLines(read: StampedLine[]): StampedLine[] {
    const repeats = { stdout: 0, stderr: 0 };
    return read.filter(({ stream, stamp }) => {
      const seen = this.seen[stream];
      if (stamp === seen.stamp) return ++repeats[stream] > seen.count;
      return stamp > seen.stamp;
    });
  }

  private remember(read: StampedLine[]) {
    for (const stream of ["stdout", "stderr"] as const) {
      const lines = read.filter((line) => line.stream === stream);
      const stamp = lines.at(-1)?.stamp;
      if (!stamp || stamp < this.seen[stream].stamp) continue;
      const count = lines.filter((line) => line.stamp === stamp).length;
      this.seen[stream] = { stamp, count };
    }
  }

  private explainFailure(log: Types.Log): StampedLine[] {
    // While an app is updated, its containers are gone for a moment.
    if (/no such container/i.test(log.stderr)) return [];
    throw new Problem(
      `Couldn't load the logs. ${plainText(log.stderr).trim().slice(0, 300)}`,
    );
  }
}

/** Both outputs come apart, each line with Docker's timestamp in front. */
export function parseLog(log: Types.Log, service: string): StampedLine[] {
  return (["stdout", "stderr"] as const).flatMap((stream) =>
    log[stream].split("\n").flatMap((line) => {
      const match = line.match(/^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/s);
      if (!match) return [];
      const [, stamp = "", rest = ""] = match;
      return {
        stamp,
        at: new Date(stamp).toISOString(),
        service,
        stream,
        // Swarm puts the name of the task between the time and the text.
        text: Bun.stripANSI(rest)
          .replace(/^\S+\.\d+\.\w+@\S+\s+\| ?/, "")
          .replace(/\r$/, ""),
      };
    }),
  );
}

/** Komodo's client can't cancel a request, so an abort just stops waiting for it. */
async function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  const stop = Promise.withResolvers<undefined>();
  const abort = () => stop.resolve(undefined);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([promise, stop.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
