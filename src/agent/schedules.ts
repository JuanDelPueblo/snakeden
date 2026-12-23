import type { AppReport } from "./apps/types.ts";
import type { AppsState } from "./protocol.ts";

/** An automation that couldn't start for this long, for example during a long update, is left out. */
const longestWaitMs = 60 * 60_000;

type Scheduled = Pick<AppReport, "id" | "about" | "deployed" | "stopped">;

/** Runs the automations whose time has come, by the clock of the machine. */
export class Schedules {
  /** Everything until here was looked at. */
  private lookedAt: number;
  private readonly due = new Map<
    string,
    { app: string; job: string; since: number }
  >();
  /**
   * When each one runs next, as it was known before that. A time that a change of the clocks leaves out
   * comes later on that day, and nobody could tell any more once the clocks have changed.
   */
  private readonly times = new Map<string, { schedule: string; at?: number }>();
  private isBusy = false;

  constructor(
    /** Whether it has begun. "later" when it has to wait for its turn, however long that takes. */
    private readonly start: (
      app: string,
      job: string,
    ) => Promise<boolean | "later">,
    private readonly now: () => number = Date.now,
  ) {
    this.lookedAt = now();
  }

  /** Runs it as soon as nothing is in its way. */
  add(app: string, job: string): void {
    const key = `${app} ${job}`;
    if (!this.due.has(key)) this.due.set(key, { app, job, since: this.now() });
  }

  async run(apps: Scheduled[]): Promise<void> {
    if (this.isBusy) return;
    this.isBusy = true;
    try {
      const now = this.now();
      // The clock was corrected, or the machine has slept. What was missed long ago stays missed.
      const from = Math.min(now, Math.max(this.lookedAt, now - longestWaitMs));
      if (this.lookedAt > now) this.times.clear();
      this.lookedAt = now;
      const known = new Set(
        running(apps).flatMap(({ id, about }) =>
          about.jobs.flatMap(({ service, isOff }) =>
            isOff ? [] : [`${id} ${service}`],
          ),
        ),
      );
      for (const { app, job, schedule } of schedulesOf(apps)) {
        const key = `${app} ${job}`;
        const before = this.times.get(key);
        const isKnown =
          before?.schedule === schedule && (before.at ?? 0) >= from;
        let next = isKnown ? before.at : nextTime(schedule, from);
        if (next !== undefined && next <= now) {
          this.due.set(key, { app, job, since: now });
          next = nextTime(schedule, now);
        }
        this.times.set(key, { schedule, at: next });
      }
      for (const [key, { app, job, since }] of this.due) {
        const isOver = !known.has(key) || now - since > longestWaitMs;
        const answer = isOver || (await this.start(app, job));
        if (answer === "later") this.due.set(key, { app, job, since: now });
        else if (answer) this.due.delete(key);
      }
    } finally {
      this.isBusy = false;
    }
  }

  next(apps: Scheduled[]): AppsState["nextRuns"] {
    return schedulesOf(apps).flatMap(({ app, job, schedule }) => {
      const at = nextTime(schedule, this.now());
      return at === undefined
        ? []
        : [{ app, job, at: new Date(at).toISOString() }];
    });
  }
}

const running = (apps: Scheduled[]) =>
  apps.filter(({ deployed, stopped }) => deployed && !stopped);

const schedulesOf = (apps: Scheduled[]) =>
  running(apps).flatMap(({ id: app, about }) =>
    about.jobs.flatMap(({ service: job, schedule, isOff }) =>
      schedule && !isOff ? [{ app, job, schedule }] : [],
    ),
  );

function nextTime(schedule: string, after: number): number | undefined {
  try {
    return Bun.cron.parse(schedule, new Date(after))?.getTime();
  } catch {
    return undefined;
  }
}
