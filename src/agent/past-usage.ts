/** Shares from 0 to 1. */
export type Busy = { processor: number; memory: number };

export const minuteMs = 60_000;
const mostMinutes = 60;
const thousandths = (value: number) => Math.round(value * 1000) / 1000;

/** How busy a machine was in each minute of the last hour. Only in memory. */
export class PastHour {
  /** By the number of the minute since 1970. */
  private readonly minutes = new Map<number, Busy>();

  set(minute: number, busy: Busy): void {
    this.minutes.set(minute, busy);
  }

  /**
   * The last hour before `now`, oldest first, and null where nobody has measured. Undefined when there is
   * nothing. A minute or two that only haven't arrived yet are no gap.
   */
  read(now = Date.now()):
    | {
        newest: number;
        processor: (number | null)[];
        memory: (number | null)[];
      }
    | undefined {
    const newest = Math.max(
      ...this.minutes.keys(),
      Math.floor(now / minuteMs) - 3,
    );
    for (const minute of this.minutes.keys()) {
      if (minute <= newest - mostMinutes) this.minutes.delete(minute);
    }
    if (this.minutes.size === 0) return undefined;
    const oldest = Math.min(...this.minutes.keys());
    const all = Array.from({ length: newest - oldest + 1 }, (_, i) =>
      this.minutes.get(oldest + i),
    );
    return {
      newest,
      processor: all.map((one) => one?.processor ?? null),
      memory: all.map((one) => one?.memory ?? null),
    };
  }
}

/** Makes the average of each minute from what comes in every few seconds. */
export class MinuteAverages {
  readonly past = new PastHour();
  private minute: number | undefined;
  private values: Busy[] = [];

  /** Whether a minute has ended with it. */
  add(busy: Busy, now: number): boolean {
    const minute = Math.floor(now / minuteMs);
    const hasEnded = this.minute !== undefined && this.minute !== minute;
    if (hasEnded) {
      const average = (of: keyof Busy) =>
        thousandths(
          this.values.reduce((sum, one) => sum + one[of], 0) /
            this.values.length,
        );
      this.past.set(this.minute!, {
        processor: average("processor"),
        memory: average("memory"),
      });
      this.values = [];
    }
    this.minute = minute;
    this.values.push(busy);
    return hasEnded;
  }
}
