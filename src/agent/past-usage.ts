/** Shares from 0 to 1. */
export type Busy = { processor: number; memory: number };
/** One minute: how it was on average, and at its highest moment. */
type Minute = { average?: Busy; peak: Busy };

export const minuteMs = 60_000;
const mostMinutes = 60;
const thousandths = (value: number) => Math.round(value * 1000) / 1000;
const higher = (a: Busy, b: Busy): Busy => ({
  processor: Math.max(a.processor, b.processor),
  memory: Math.max(a.memory, b.memory),
});

/** The minutes of an hour, oldest first, and null where nobody has measured. */
export type Hour = {
  /** The number of the last one. */
  newest: number;
  averages: (Busy | null)[];
  peaks: (Busy | null)[];
  /** The highest moment of all, also of the minute that hasn't ended yet. */
  highest: Busy;
};

/** How busy a machine was in each minute of the last hour. Only in memory. */
export class PastHour {
  /** By the number of the minute since 1970. */
  private readonly minutes = new Map<number, Minute>();

  /** A minute that is over. */
  set(minute: number, average: Busy, peak = average): void {
    const known = this.minutes.get(minute);
    this.minutes.set(minute, {
      ...{ average, peak: known ? higher(known.peak, peak) : peak },
    });
  }

  /** What it is now, so that the highest moment is known before its minute is over. */
  note(busy: Busy, now = Date.now()): void {
    const minute = Math.floor(now / minuteMs);
    const known = this.minutes.get(minute);
    const its = {
      processor: thousandths(busy.processor),
      memory: thousandths(busy.memory),
    };
    const peak = known ? higher(known.peak, its) : its;
    this.minutes.set(minute, { ...known, peak });
  }

  /**
   * The last hour before `now`. Undefined when no minute of it is known. A minute or two that only haven't
   * arrived yet are no gap.
   */
  read(now = Date.now()): Hour | undefined {
    const current = Math.floor(now / minuteMs);
    for (const minute of this.minutes.keys()) {
      // The clock can have been wrong, and then what it said about later would hide everything new.
      if (minute > current || minute < current - mostMinutes) {
        this.minutes.delete(minute);
      }
    }
    const over = this.minutes.keys().filter((minute) => {
      return this.minutes.get(minute)!.average !== undefined;
    });
    const known = [...over];
    if (known.length === 0) return undefined;
    const newest = Math.max(...known, current - 3);
    const oldest = Math.max(Math.min(...known), newest - mostMinutes + 1);
    const all = Array.from({ length: newest - oldest + 1 }, (_, i) =>
      this.minutes.get(oldest + i),
    );
    return {
      newest,
      averages: all.map((one) => one?.average ?? null),
      peaks: all.map((one) => (one?.average ? one.peak : null)),
      highest: [...this.minutes.values()]
        .map(({ peak }) => peak)
        .reduce(higher),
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
      const peak = this.values.reduce(higher);
      this.past.set(
        this.minute!,
        { processor: average("processor"), memory: average("memory") },
        {
          processor: thousandths(peak.processor),
          memory: thousandths(peak.memory),
        },
      );
      this.values = [];
    }
    this.minute = minute;
    this.values.push(busy);
    return hasEnded;
  }
}

/** As they go over the line. */
export const inLists = (minutes: (Busy | null)[]) => ({
  processor: minutes.map((one) => one && one.processor),
  memory: minutes.map((one) => one && one.memory),
});
