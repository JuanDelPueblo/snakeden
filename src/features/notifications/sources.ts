import type { Database } from "bun:sqlite";
import type { NotificationSource } from "./shared.ts";

const own = {
  critical: "Critical alerts",
  alerts: "Other alerts",
  machines: "Machines and connections",
  operations: "Changes",
  automations: "Failed automations",
};

export const topicSource = (topic: string) => `topic:${topic}`;

/** Which kinds of news reach the devices. All do, until someone turns one off. */
export class Sources {
  private readonly names = new Map(Object.entries(own));

  constructor(private readonly database: Database) {}

  setTopics(topics: string[]): void {
    for (const id of this.names.keys()) {
      if (!Object.hasOwn(own, id)) this.names.delete(id);
    }
    for (const topic of topics) this.names.set(topicSource(topic), topic);
  }

  list(): NotificationSource[] {
    return [...this.names].map(([id, name]) => ({
      id,
      name,
      push: this.reachesDevices(id),
    }));
  }

  has(id: string): boolean {
    return this.names.has(id);
  }

  reachesDevices(id: string): boolean {
    return !this.database
      .query("SELECT 1 FROM muted_sources WHERE id = ?")
      .get(id);
  }

  muted(): string[] {
    return this.database
      .query<{ id: string }, []>("SELECT id FROM muted_sources ORDER BY id")
      .all()
      .map(({ id }) => id);
  }

  setPush(id: string, push: boolean): void {
    this.database
      .query(
        push
          ? "DELETE FROM muted_sources WHERE id = ?"
          : "INSERT OR IGNORE INTO muted_sources (id) VALUES (?)",
      )
      .run(id);
  }
}
