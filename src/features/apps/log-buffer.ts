import type { LogLine } from "@/core/types.ts";
import { cleanText, levelOf, type LogLevel } from "./log-text.ts";

export type Line = {
  /** Counts up, so a line can be found again. */
  key: number;
  /** ISO date */
  at?: string;
  /** In the time zone of this device. */
  time: string;
  day: string;
  service: string;
  text: string;
  level?: LogLevel;
};

/** Lines are drawn and dropped a chunk at a time. A chunk never changes, it gets replaced. */
export type Chunk = { key: number; lines: readonly Line[] };

export const mostLines = 5000;
const chunkSize = 100;

/** Stands where lines are missing. It belongs to no service. */
const gapText = "Some lines are missing here.";
export const isGap = ({ service }: Line) => service === "";

/**
 * The newest lines of a log. While it is held, new lines wait outside, so that nothing moves for a
 * person who reads.
 */
export class LogBuffer {
  chunks: readonly Chunk[] = [];
  held = false;
  /** How many lines came while it was held. */
  missed = 0;
  /** The log goes back further than this. */
  cut = false;

  private waiting: Line[] = [];
  private nextKey = 0;

  get count(): number {
    return this.chunks.reduce((sum, { lines }) => sum + lines.length, 0);
  }

  /**
   * Takes the first lines of a new connection, which are the last `asked` ones of the log. Most of
   * them may be here already. Lines have no number, so they are compared by what they say and when.
   */
  start(lines: LogLine[], asked: number): void {
    const known = new Map<string, number>();
    for (const line of this.everything()) {
      const sign = signOf(line);
      known.set(sign, (known.get(sign) ?? 0) + 1);
    }
    const all = lines.map((line) => this.read(line));
    const fresh = all.filter((line) => {
      const sign = signOf(line);
      const count = known.get(sign) ?? 0;
      if (count > 0) known.set(sign, count - 1);
      return count === 0;
    });
    const mayMissSome = all.length >= asked && fresh.length === all.length;
    if (known.size === 0) this.cut = mayMissSome;
    else if (mayMissSome) {
      fresh.unshift(
        this.read({ service: "", stream: "stdout", text: gapText }),
      );
    }
    this.add(fresh);
  }

  append(lines: LogLine[]): void {
    this.add(lines.map((line) => this.read(line)));
  }

  hold(): void {
    this.held = true;
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    this.missed = 0;
    const lines = this.waiting;
    this.waiting = [];
    this.add(lines);
  }

  /** Also the lines that wait. */
  *everything(): Generator<Line> {
    for (const { lines } of this.chunks) yield* lines;
    yield* this.waiting;
  }

  private add(lines: Line[]): void {
    if (this.held) {
      this.missed += lines.length;
      this.waiting.push(...lines);
      // What is dropped here would be the first to go after the release as well.
      const extra = this.waiting.length - mostLines - chunkSize;
      if (extra > 0) this.waiting.splice(0, extra);
      return;
    }
    if (lines.length === 0) return;

    const chunks = [...this.chunks];
    let rest = lines;
    const last = chunks.at(-1);
    if (last && last.lines.length < chunkSize) {
      const space = chunkSize - last.lines.length;
      chunks[chunks.length - 1] = {
        key: last.key,
        lines: [...last.lines, ...rest.slice(0, space)],
      };
      rest = rest.slice(space);
    }
    for (let start = 0; start < rest.length; start += chunkSize) {
      const part = rest.slice(start, start + chunkSize);
      chunks.push({ key: part[0]!.key, lines: part });
    }
    this.chunks = chunks;
    let count = this.count;
    let drop = 0;
    while (count - chunks[drop]!.lines.length >= mostLines) {
      count -= chunks[drop]!.lines.length;
      drop += 1;
    }
    if (drop > 0) {
      this.chunks = chunks.slice(drop);
      this.cut = true;
    }
  }

  private read({ at, service, text: raw }: LogLine): Line {
    const text = cleanText(raw);
    const date = at === undefined ? undefined : new Date(at);
    return {
      key: this.nextKey++,
      at,
      time: date ? timeOf(date) : "",
      day: date ? date.toDateString() : "",
      service,
      text,
      level: levelOf(text),
    };
  }
}

const signOf = ({ at, service, text }: Line) => `${at} ${service} ${text}`;

const two = (value: number) => String(value).padStart(2, "0");
const timeOf = (date: Date) =>
  `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
