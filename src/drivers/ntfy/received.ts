import type { Database } from "bun:sqlite";
import type { NtfyMessage } from "./messages.ts";

const marginSeconds = 60;
const daySeconds = 24 * 60 * 60;

/** Remembers which messages arrived, for as long as ntfy could send them again. */
export class Received {
  constructor(private readonly database: Database) {}

  /**
   * The id to continue from: the last one that is at least a minute older than the newest. A delayed
   * message counts from its planned time but goes out seconds later, so it can arrive after a newer
   * one, and continuing from the newest would miss it. Asking for too much is safe, because `accept`
   * skips what is known. ntfy sends everything it still has after an id that it has forgotten.
   */
  since(): string {
    // ntfy never stores a message without an end, so it can't continue from one.
    const newest = this.database
      .query<{ time: number | null }, []>(
        "SELECT max(time) AS time FROM ntfy_messages WHERE expires > 0",
      )
      .get()?.time;
    if (typeof newest !== "number") return "all";
    const row =
      this.database
        .query<{ id: string }, [number]>(
          `SELECT id FROM ntfy_messages WHERE expires > 0 AND time <= ?
          ORDER BY time DESC, rowid DESC LIMIT 1`,
        )
        .get(newest - marginSeconds) ??
      this.database
        .query<{ id: string }, []>(
          `SELECT id FROM ntfy_messages WHERE expires > 0
          ORDER BY time, rowid LIMIT 1`,
        )
        .get();
    return row!.id;
  }

  /**
   * The same for these topics. One that is new, or that ntfy has refused for a while, needs older
   * messages than the others.
   */
  sinceFor(topics: string[]): string {
    const starts = topics.map((topic) => {
      const row = this.database
        .query<{ behind: string | null }, [string]>(
          "SELECT behind FROM ntfy_topics WHERE topic = ?",
        )
        .get(topic);
      return row ? row.behind : "all";
    });
    const older = [...new Set(starts)].filter((one) => one !== null);
    if (older.length === 0) return this.since();
    const times = older.map((id) =>
      id === "all" ? undefined : this.timeOf(id),
    );
    // What isn't known here anymore isn't in ntfy either, so everything that it has is newer.
    if (times.includes(undefined)) return "all";
    return older[times.indexOf(Math.min(...(times as number[])))]!;
  }

  private timeOf(id: string): number | undefined {
    return this.database
      .query<{ time: number }, [string]>(
        "SELECT time FROM ntfy_messages WHERE id = ?",
      )
      .get(id)?.time;
  }

  /** Forgets topics that nobody follows anymore. If one comes back, it's a new one. */
  keepOnly(topics: string[]): void {
    this.database.transaction(() => {
      const known = this.database
        .query<{ topic: string }, []>("SELECT topic FROM ntfy_topics")
        .all();
      for (const { topic } of known) {
        if (topics.includes(topic)) continue;
        this.database
          .query("DELETE FROM ntfy_topics WHERE topic = ?")
          .run(topic);
      }
    })();
  }

  /**
   * Notes from when on messages are news. `now` is ntfy's own clock. `topics` are those that ntfy sends
   * from now on.
   */
  follow(topics: string[], now: number): void {
    this.database.transaction(() => {
      for (const topic of topics) {
        this.database
          .query(
            "INSERT OR IGNORE INTO ntfy_topics (topic, since, behind) VALUES (?, ?, 'all')",
          )
          .run(topic, now);
      }
      this.database
        .query("DELETE FROM ntfy_messages WHERE max(expires, time) < ?")
        .run(now - daySeconds);
    })();
  }

  /** Notes where a topic stopped, before messages on other topics move on. */
  leaveBehind(topic: string): void {
    this.database
      .query(
        "UPDATE ntfy_topics SET behind = ? WHERE topic = ? AND behind IS NULL",
      )
      .run(this.since(), topic);
  }

  /** Everything that ntfy had for these topics has arrived. */
  caughtUp(topics: string[]): void {
    for (const topic of topics) {
      this.database
        .query(
          "UPDATE ntfy_topics SET behind = NULL WHERE topic = ? AND behind IS NOT NULL",
        )
        .run(topic);
    }
  }

  isOld({ topic, time }: NtfyMessage): boolean {
    const row = this.database
      .query<{ since: number }, [string]>(
        "SELECT since FROM ntfy_topics WHERE topic = ?",
      )
      .get(topic);
    return row !== null && time < row.since;
  }

  /**
   * Remembers a message. Returns false for one that arrived before, or that a later update of the
   * same message has overtaken, which happens when both arrive while the den catches up.
   */
  accept(message: NtfyMessage): boolean {
    const {
      id,
      topic,
      time,
      expires = 0,
      sequence_id: sequence = id,
    } = message;
    const added = this.database
      .query(
        `INSERT OR IGNORE INTO ntfy_messages (id, topic, sequence, time, expires)
        VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, topic, sequence, time, expires).changes;
    if (added === 0) return false;
    return !this.database
      .query(
        "SELECT 1 FROM ntfy_messages WHERE topic = ? AND sequence = ? AND time > ?",
      )
      .get(topic, sequence, time);
  }
}
