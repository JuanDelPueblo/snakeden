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

  /** Notes from when on messages are news. `now` is ntfy's own clock. */
  follow(topics: string[], now: number): void {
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
      for (const topic of topics) {
        this.database
          .query(
            "INSERT OR IGNORE INTO ntfy_topics (topic, since) VALUES (?, ?)",
          )
          .run(topic, now);
      }
      this.database
        .query("DELETE FROM ntfy_messages WHERE max(expires, time) < ?")
        .run(now - daySeconds);
    })();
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
