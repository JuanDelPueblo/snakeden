import { sleep } from "./connection.ts";
import type { AppEngine, AppLogLine } from "./apps/types.ts";
import type { AgentMessage, LogLine } from "./protocol.ts";
import { AgentProblem } from "./system.ts";

const longestLine = 8 * 1024;
/** What waits for a slow reader at most, in characters. Older lines make room for newer ones. */
const mostWaiting = 2 * 1024 * 1024;
/** What a line takes besides its text. */
const lineSize = 100;
const againMs = 2_000;

/** Lines on their way to somebody who may be slower than the app that writes them. */
export class LogFeed {
  private readonly waiting: LogLine[] = [];
  private size = 0;
  private lost = 0;
  /** Set when there is more to take. */
  ready = Promise.withResolvers<void>();

  add(lines: AppLogLine[]): void {
    for (const line of lines) {
      const text = cut(line.text);
      this.waiting.push({ ...line, text });
      this.size += text.length + lineSize;
    }
    while (this.size > mostWaiting) {
      this.size -= this.waiting.shift()!.text.length + lineSize;
      this.lost++;
    }
    if (lines.length > 0) this.ready.resolve();
  }

  /** Lines that fit into one message of about this many bytes. Empty when there are none. */
  take(bytes: number): LogLine[] {
    const lines: LogLine[] = [];
    const [first] = this.waiting;
    if (this.lost > 0 && first) {
      const text = `(${this.lost} lines are missing here, because the connection is slow)`;
      lines.push({ service: first.service, stream: "stderr", text });
      this.lost = 0;
    }
    let room = bytes;
    while (this.waiting.length > 0 && lines.length < 5000) {
      const size = sizeOf(this.waiting[0]!);
      if (size > room && lines.length > 0) break;
      room -= size;
      const line = this.waiting.shift()!;
      this.size -= line.text.length + lineSize;
      lines.push(line);
    }
    if (this.waiting.length === 0) this.ready = Promise.withResolvers();
    return lines;
  }
}

/** As it grows in the sealed message. */
export const sizeOf = (line: LogLine) =>
  Buffer.byteLength(JSON.stringify(JSON.stringify(line))) + 1;

export const cut = (text: string) =>
  text.length <= longestLine
    ? text.toWellFormed()
    : `${text.slice(0, longestLine - 2).toWellFormed()} …`;

type Engine = Pick<AppEngine, "list" | "logs" | "followLogs">;

/**
 * Puts the last lines of an app into a feed, and then each new one, also after the app was started again.
 * Ends with `signal`.
 */
export async function followApp(
  engine: Engine,
  { app, service, lines }: { app: string; service?: string; lines: number },
  feed: LogFeed,
  signal: AbortSignal,
): Promise<void> {
  const report = (await engine.list()).find(({ id }) => id === app);
  if (!report) throw new AgentProblem("This machine doesn't have this app.");
  const services = report.services.filter(({ role }) => role !== "job");
  if (service && !report.services.some(({ name }) => name === service)) {
    throw new AgentProblem(`This app has no service called ${service}.`);
  }
  const first = await engine.logs(app, { service, lines });
  const known = new Known();
  feed.add(known.addNew(first));
  await Promise.all(
    services
      .map(({ name }) => name)
      .filter((name) => !service || name === service)
      .map((name) => followService(engine, app, name, known, feed, signal)),
  );
}

async function followService(
  engine: Engine,
  app: string,
  service: string,
  known: Known,
  feed: LogFeed,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const ending = new AbortController();
      // What was written between the first look and this one, or while nobody followed.
      const following = engine.followLogs(
        app,
        { service },
        (lines) => feed.add(known.addNew(lines)),
        AbortSignal.any([signal, ending.signal]),
      );
      // It's awaited below, but it can fail before that.
      following.catch(() => {});
      try {
        const since = known.newest(service);
        const missed = await engine.logs(app, { service, since, lines: 1000 });
        feed.add(known.addNew(missed));
        await following;
      } finally {
        ending.abort();
        await following.catch(() => {});
      }
    } catch (error) {
      if (!signal.aborted)
        console.error(`The logs of ${app} broke off:`, error);
    }
    // The app was stopped, or is just being started again.
    await sleep(againMs, signal);
  }
}

/** Tells lines apart that arrive twice, because two ways of asking overlap. */
class Known {
  /** Hashes, because the lines themselves could take a hundred megabytes. */
  private readonly lines = new Set<number | bigint>();
  private readonly last = new Map<string, string>();

  newest(service: string): string | undefined {
    return this.last.get(service);
  }

  addNew(lines: AppLogLine[]): AppLogLine[] {
    return lines.filter(({ at, service, stream, text }) => {
      if (!at) return true;
      const key = Bun.hash(`${at} ${service} ${stream} ${text}`);
      if (this.lines.has(key)) return false;
      this.lines.add(key);
      if (this.lines.size > 10_000) {
        this.lines.delete(this.lines.values().next().value!);
      }
      if (at > (this.last.get(service) ?? "")) this.last.set(service, at);
      return true;
    });
  }
}

const mostStreams = 8;

/** Sends the logs that the den has asked for, all together no faster than the line takes them. */
export class LogStreams {
  private readonly options: LogStreamsOptions;
  private readonly streams = new Map<
    string,
    { feed: LogFeed; ending: AbortController }
  >();
  private isSending = false;

  constructor(options: LogStreamsOptions) {
    this.options = options;
  }

  start(
    id: string,
    follow: (feed: LogFeed, signal: AbortSignal) => Promise<void>,
  ): void {
    if (this.streams.has(id)) return;
    const { send } = this.options;
    if (this.streams.size >= mostStreams) {
      const problem = "Too many logs are open. Close some of them.";
      return send({ type: "log-end", id, problem });
    }
    const stream = { feed: new LogFeed(), ending: new AbortController() };
    this.streams.set(id, stream);
    void this.deliver();
    follow(stream.feed, stream.ending.signal).then(
      () => this.end(id),
      (error) => {
        if (stream.ending.signal.aborted) return;
        if (!(error instanceof AgentProblem)) console.error(error);
        this.end(
          id,
          error instanceof AgentProblem
            ? error.message
            : "The logs can't be read. The log of the machine has the details.",
        );
      },
    );
  }

  stop(id: string): void {
    this.streams.get(id)?.ending.abort();
    this.streams.delete(id);
  }

  /** The line is gone, and with it everybody who reads. */
  stopAll(): void {
    for (const id of [...this.streams.keys()]) this.stop(id);
  }

  private end(id: string, problem?: string): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    const lines = stream.feed.take(this.options.messageBytes);
    if (lines.length > 0) this.options.send({ type: "log", id, lines });
    this.stop(id);
    this.options.send({ type: "log-end", id, ...(problem && { problem }) });
  }

  private async deliver(): Promise<void> {
    if (this.isSending) return;
    this.isSending = true;
    const { send, waitingBytes, messageBytes, everyMs } = this.options;
    try {
      while (this.streams.size > 0) {
        const all = [...this.streams];
        const changed = new AbortController();
        await Promise.race([
          ...all.map(([, { feed }]) => feed.ready.promise),
          // Another stream may have begun.
          sleep(500, changed.signal),
        ]);
        changed.abort();
        for (const [id, { feed }] of all) {
          if (waitingBytes() > messageBytes) break;
          const lines = this.streams.has(id) ? feed.take(messageBytes) : [];
          if (lines.length === 0) continue;
          send({ type: "log", id, lines });
          // The den ends a line on which too many messages arrive.
          await Bun.sleep(everyMs);
        }
        if (waitingBytes() > messageBytes) await Bun.sleep(everyMs);
      }
    } finally {
      this.isSending = false;
    }
  }
}

type LogStreamsOptions = {
  send(message: AgentMessage): void;
  /** What the line hasn't taken yet. */
  waitingBytes(): number;
  messageBytes: number;
  everyMs: number;
};
