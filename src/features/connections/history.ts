import type { Database } from "bun:sqlite";
import { listConnections } from "../../core/connection-list.ts";
import { databaseProblem } from "../../core/database.ts";
import type { Den } from "../../core/den.ts";
import type { ConnectionEvent } from "../../core/drivers.ts";
import { hideSecrets, logError } from "../../core/log.ts";
import type { DenState } from "../../core/types.ts";
import type { Day, HourState, PastEvent } from "./shared.ts";

const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;

const lookMs = 5 * second;
/** The end of a den is known to this precision. */
const aliveMs = minute;
const keepMs = 7 * day;
const mostEvents = 50;
const shownEvents = 12;
/** A restart of the den after an update takes less than this, and isn't worth a line. */
const shortMs = 2 * minute;
const longestText = 300;
/** A computer without a battery for its clock begins in 1970, until it has asked somebody. */
const firstDay = Date.parse("2026-01-01");

type StateRow = {
  at: number;
  works: number;
  problem: string | null;
  since: number;
};
type Run = { started_at: number; seen_at: number };
/** A time in which nothing changed. `works` is missing while the den was off or didn't know. */
type Span = { from: number; to: number; works?: boolean; problem?: string };

/**
 * When each connection worked and when it didn't, for some days. A row is written only when that changes,
 * and once after each start of the den, so a quiet week is a handful of rows.
 */
export class ConnectionHistory {
  /** What this den has seen last, by connection. */
  private readonly now = new Map<
    string,
    { works: boolean; problem?: string }
  >();
  private startedAt = 0;
  private aliveAt = 0;

  constructor(private readonly database: Database) {}

  start({ state }: Pick<Den, "state">, signal: AbortSignal): void {
    const look = () => {
      try {
        this.look(state.read(), Date.now());
      } catch (error) {
        // The disk is full, which people hear about elsewhere.
        if (databaseProblem(error)) return;
        logError("Couldn't write down how the connections are", error);
      }
    };
    look();
    const timer = setInterval(look, lookMs);
    signal.addEventListener("abort", () => clearInterval(timer));
  }

  look(state: Readonly<DenState>, now: number): void {
    if (now < firstDay) return;
    // The first look, or somebody has set the clock back. After a long sleep of the computer, or with a
    // clock that was wrong until now, nobody knows what was in between.
    const isNewRun =
      this.startedAt === 0 ||
      now < this.aliveAt ||
      now - this.aliveAt > aliveMs + shortMs;
    if (isNewRun) {
      this.now.clear();
      this.forgetFuture(now);
      this.startedAt = now;
      this.forgetOld(now);
      this.database
        .query("INSERT OR REPLACE INTO den_runs VALUES (?, ?)")
        .run(now, now);
      this.aliveAt = now;
    } else if (now - this.aliveAt >= aliveMs) {
      this.seen(now);
      if (Math.floor(now / hour) !== Math.floor((now - aliveMs) / hour)) {
        this.forgetOld(now);
      }
    }

    const listed = listConnections(state);
    for (const { id, state, problem } of listed) {
      if (state === "connecting") continue;
      const works = state === "connected";
      this.note(id, works, works ? undefined : problem, now);
    }
    const ids = new Set(listed.map(({ id }) => id));
    for (const id of this.now.keys()) if (!ids.has(id)) this.now.delete(id);
  }

  private seen(now: number): void {
    this.database
      .query("UPDATE den_runs SET seen_at = ? WHERE started_at = ?")
      .run(now, this.startedAt);
    this.aliveAt = now;
  }

  private note(
    connection: string,
    works: boolean,
    problem: string | undefined,
    now: number,
  ): void {
    const last = this.now.get(connection);
    // Another reason is worth a new row, but the same trouble goes on.
    if (last?.works === works && isSame(last.problem, problem)) return;
    const before = this.database
      .query<StateRow, [string]>(
        "SELECT * FROM connection_states WHERE connection = ? ORDER BY at DESC LIMIT 1",
      )
      .get(connection);
    const goesOn = before !== null && (before.works === 1) === works;
    this.database
      .query("INSERT OR REPLACE INTO connection_states VALUES (?, ?, ?, ?, ?)")
      .run(
        connection,
        now,
        Number(works),
        problem === undefined ? null : clean(problem),
        goesOn ? before.since : now,
      );
    this.now.set(connection, { works, problem });
    this.seen(now);
  }

  /**
   * Writes down what a driver tells. The same as before only moves on in time. A full disk must not stop
   * the driver.
   */
  happened(
    connection: string,
    events: ConnectionEvent[],
    now = Date.now(),
  ): void {
    try {
      this.keepEvents(connection, events, now);
    } catch (error) {
      if (!databaseProblem(error)) throw error;
    }
  }

  private keepEvents(
    connection: string,
    events: ConnectionEvent[],
    now: number,
  ): void {
    this.database.transaction(() => {
      for (const { text, kind = null } of events) {
        const shown = clean(text);
        this.database
          .query(
            `DELETE FROM connection_events WHERE id = (
              SELECT id FROM connection_events WHERE connection = ? ORDER BY id DESC LIMIT 1
            ) AND text = ?`,
          )
          .run(connection, shown);
        this.database
          .query(
            "INSERT INTO connection_events (connection, at, text, kind) VALUES (?, ?, ?, ?)",
          )
          .run(connection, now, shown, kind);
      }
      this.database
        .query(
          `DELETE FROM connection_events WHERE connection = $connection AND id NOT IN (
            SELECT id FROM connection_events WHERE connection = $connection ORDER BY id DESC LIMIT $most
          )`,
        )
        .run({ connection, most: mostEvents });
    })();
  }

  /** Since when it is as it is now. */
  since(connection: string): number | undefined {
    const row = this.database
      .query<{ since: number }, [string]>(
        "SELECT since FROM connection_states WHERE connection = ? ORDER BY at DESC LIMIT 1",
      )
      .get(connection);
    return row?.since;
  }

  /** When the service last refused to save something, unless something was saved after that. */
  lastRefusal(connection: string): number | undefined {
    const row = this.database
      .query<{ at: number; kind: string }, [string]>(
        `SELECT at, kind FROM connection_events
        WHERE connection = ? AND kind IS NOT NULL ORDER BY id DESC LIMIT 1`,
      )
      .get(connection);
    return row?.kind === "refused" ? row.at : undefined;
  }

  /** The last 24 hours, one after the other. */
  day(connection: string, now = Date.now()): Day {
    const from = now - day;
    const spans = this.spans(connection, from, now);
    const hours = bucketSpans(spans, from, day, 24);
    const lengthOf = (works: boolean | undefined) =>
      spans
        .filter((span) => span.works === works)
        .reduce((sum, span) => sum + span.to - span.from, 0);
    return {
      hours,
      failedMs: lengthOf(false),
      unknownMs: lengthOf(undefined),
    };
  }

  /** The last 24 hours in 96 fifteen-minute slices, oldest first. */
  daySlices(connection: string, now = Date.now()): HourState[] {
    const from = now - day;
    return bucketSpans(this.spans(connection, from, now), from, day, 96);
  }

  /** What has happened, the newest first: outages, times without the den, and what the driver told. */
  events(connection: string, now = Date.now()): PastEvent[] {
    const told = this.database
      .query<{ at: number; text: string; kind: string | null }, [string]>(
        "SELECT at, text, kind FROM connection_events WHERE connection = ? ORDER BY id DESC",
      )
      .all(connection)
      .map(({ at, text, kind }): PastEvent => ({
        ...{ at: iso(at), text },
        ...(kind === "refused" && { isProblem: true }),
      }));
    const outages: PastEvent[] = [];
    const spans = this.spans(connection, now - keepMs, now);
    let outage: { from: number; to: number; problem?: string } | undefined;
    const end = (isOver: boolean) => {
      if (!outage) return;
      const { from, to, problem = "No answer" } = outage;
      outages.push({
        ...{ at: iso(from), isProblem: true, text: problem.replace(/\.$/, "") },
        ...(isOver && { lastedMs: to - from }),
      });
      outage = undefined;
    };
    for (const [index, { from, to, works, problem }] of spans.entries()) {
      if (works === false) {
        // The same trouble goes on while the den is off.
        if (outage && isSame(outage.problem, problem)) outage.to = to;
        else {
          end(true);
          outage = { from, to, ...(problem && { problem }) };
        }
      } else if (works) end(true);
      else if (index > 0 && to - from >= shortMs) {
        outages.push({
          ...{ at: iso(from), text: "SnakeDen was off", lastedMs: to - from },
        });
      }
    }
    end(false);
    return [...told, ...outages]
      .toSorted((a, b) => b.at.localeCompare(a.at))
      .slice(0, shownEvents);
  }

  /** Every moment between the two belongs to exactly one span. */
  private spans(connection: string, from: number, to: number): Span[] {
    const rows = this.database
      .query<StateRow, [string, number]>(
        "SELECT * FROM connection_states WHERE connection = ? AND at < ? ORDER BY at",
      )
      .all(connection, to);
    const runs = this.database
      .query<Run, [number]>(
        "SELECT * FROM den_runs WHERE started_at < ? ORDER BY started_at",
      )
      .all(to);
    const spans: Span[] = [];
    let end = from;
    const add = (until: number, rest: Pick<Span, "works" | "problem"> = {}) => {
      const next = Math.min(until, to);
      if (next <= end) return;
      const last = spans.at(-1);
      if (
        last &&
        last.works === rest.works &&
        isSame(last.problem, rest.problem)
      ) {
        last.to = next;
      } else spans.push({ from: end, to: next, ...rest });
      end = next;
    };
    for (const [index, { started_at, seen_at }] of runs.entries()) {
      const next = runs[index + 1]?.started_at ?? to;
      const stop = started_at === this.startedAt ? to : Math.min(seen_at, next);
      const own = rows.filter(({ at }) => at >= started_at && at < next);
      for (const [place, { at, works, problem }] of own.entries()) {
        add(at);
        add(Math.max(at, Math.min(own[place + 1]?.at ?? stop, stop)), {
          works: works === 1,
          ...(problem !== null && { problem }),
        });
      }
    }
    add(to);
    return spans;
  }

  /** Rows from a clock that was ahead would count as the newest ones for a long time. */
  private forgetFuture(now: number): void {
    this.database.transaction(() => {
      for (const sql of [
        "DELETE FROM connection_states WHERE at > ?",
        "DELETE FROM connection_events WHERE at > ?",
        "DELETE FROM den_runs WHERE started_at > ?",
      ]) {
        this.database.query(sql).run(now);
      }
      this.database
        .query("UPDATE den_runs SET seen_at = ? WHERE seen_at > ?")
        .run(now, now);
    })();
  }

  private forgetOld(now: number): void {
    const before = now - keepMs;
    this.database.transaction(() => {
      this.database
        .query("DELETE FROM connection_events WHERE at < ?")
        .run(before);
      // The newest of each stays, because nothing may have changed since.
      this.database
        .query(
          `DELETE FROM connection_states WHERE at < ? AND at < (
            SELECT max(at) FROM connection_states AS newest
            WHERE newest.connection = connection_states.connection
          )`,
        )
        .run(before);
      this.database
        .query("DELETE FROM den_runs WHERE seen_at < ? AND started_at <> ?")
        .run(before, this.startedAt);
    })();
  }
}

/** Splits a time window into equal slices. One failure marks the whole slice. */
function bucketSpans(
  spans: Span[],
  from: number,
  windowMs: number,
  count: number,
): HourState[] {
  const step = windowMs / count;
  return Array.from({ length: count }, (_, index): HourState => {
    const start = from + index * step;
    const inside = spans.filter(
      (span) => span.to > start && span.from < start + step,
    );
    if (inside.some(({ works }) => works === false)) return "failed";
    return inside.some(({ works }) => works) ? "worked" : "unknown";
  });
}

/** "44 days ago" and "45 days ago" are the same trouble. */
const isSame = (one = "", other = "") =>
  one.replace(/\d+/g, "0") === other.replace(/\d+/g, "0");

const iso = (at: number) => new Date(at).toISOString();

/** Some of these texts come from the service itself. */
const clean = (text: string) =>
  hideSecrets(text).replace(/\s+/g, " ").trim().slice(0, longestText);
