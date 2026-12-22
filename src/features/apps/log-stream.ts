import type { LogLine } from "@/core/types.ts";
import { silenceMs } from "@/web/live.ts";
import { type Chunk, LogBuffer } from "./log-buffer.ts";

export type LogState = {
  status:
    | "opening"
    | "live"
    | "reconnecting"
    /** The den says that there is nothing more to come, because the app stopped. */
    | "ended"
    | "failed";
  /** Set when the status is "failed". */
  problem?: string;
  chunks: readonly Chunk[];
  count: number;
  cut: boolean;
  held: boolean;
  missed: number;
};

/** How many lines to ask for. More would make a phone wait. */
const askedLines = 1000;
const longestWaitMs = 30_000;
/** Faster than anyone reads, and slow enough to leave the page time for everything else. */
const drawEveryMs = 200;

/** Follows the log of one app until `close`. It reconnects by itself. */
export class LogStream {
  readonly buffer = new LogBuffer();
  private state: LogState = this.look("opening");
  private readonly listeners = new Set<() => void>();
  private source: EventSource | undefined;
  private aliveAt = 0;
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private drawing: ReturnType<typeof setTimeout> | undefined;
  private watch: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly appId: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  read = () => this.state;

  /** Returns what closes it. */
  open(): () => void {
    this.connect();
    this.watch = setInterval(this.check, 5000);
    // Phones close connections in the background without telling the page.
    document.addEventListener("visibilitychange", this.wake);
    addEventListener("online", this.wake);
    addEventListener("offline", this.lose);
    return () => {
      this.disconnect();
      clearTimeout(this.drawing);
      this.drawing = undefined;
      clearInterval(this.watch);
      document.removeEventListener("visibilitychange", this.wake);
      removeEventListener("online", this.wake);
      removeEventListener("offline", this.lose);
    };
  }

  connect = () => {
    this.disconnect();
    if (this.state.status !== "opening") this.show("reconnecting");
    const source = new EventSource(
      `/api/apps/logs?id=${encodeURIComponent(this.appId)}&lines=${askedLines}`,
    );
    this.source = source;
    this.aliveAt = Date.now();
    let first = true;

    const alive = () => {
      this.aliveAt = Date.now();
    };
    source.addEventListener("open", alive);
    source.addEventListener("heartbeat", alive);
    source.addEventListener("lines", (event: MessageEvent<string>) => {
      alive();
      this.failures = 0;
      const lines = JSON.parse(event.data) as LogLine[];
      if (first) {
        this.buffer.start(lines, askedLines);
        this.show("live");
      } else {
        this.buffer.append(lines);
        this.drawSoon();
      }
      first = false;
    });
    source.addEventListener("end", () => {
      this.disconnect();
      this.show("ended");
    });
    source.addEventListener("problem", (event: MessageEvent<string>) => {
      this.disconnect();
      const { problem } = JSON.parse(event.data) as { problem: string };
      this.show("failed", problem);
    });
    // The browser's own retry has no backoff and gives up on some errors.
    source.addEventListener("error", this.lose);
  };

  private lose = () => {
    if (!this.source) return;
    this.disconnect();
    this.show("reconnecting");
    const wait = Math.min(1000 * 2 ** this.failures, longestWaitMs);
    this.failures += 1;
    this.retry = setTimeout(this.connect, wait * (0.75 + Math.random() / 2));
  };

  /** Keeps what is on screen as it is. New lines wait. */
  hold = () => {
    this.buffer.hold();
    this.show(this.state.status, this.state.problem);
  };

  release = () => {
    this.buffer.release();
    this.show(this.state.status, this.state.problem);
  };

  private disconnect() {
    clearTimeout(this.retry);
    this.source?.close();
    this.source = undefined;
  }

  private get silent(): boolean {
    return Date.now() - this.aliveAt > silenceMs;
  }

  private check = () => {
    if (this.source && this.silent) this.connect();
  };

  /** Somebody is looking again, or the network is back. */
  private wake = () => {
    const { status } = this.state;
    if (document.visibilityState !== "visible") return;
    if (status === "ended" || status === "failed") return;
    if (!this.source || this.silent) this.connect();
  };

  private drawSoon() {
    this.drawing ??= setTimeout(
      () => this.show(this.state.status, this.state.problem),
      drawEveryMs,
    );
  }

  private show(status: LogState["status"], problem?: string) {
    clearTimeout(this.drawing);
    this.drawing = undefined;
    this.state = this.look(status, problem);
    for (const listener of this.listeners) listener();
  }

  private look(status: LogState["status"], problem?: string): LogState {
    const { chunks, count, cut, held, missed } = this.buffer;
    return { status, problem, chunks, count, cut, held, missed };
  }
}
