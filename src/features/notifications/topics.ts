import type { Database } from "bun:sqlite";
import { Problem, type TopicsDriver } from "../../core/drivers.ts";
import type { LiveState } from "../../core/state.ts";
import type { Inbox } from "./inbox.ts";
import type { Topic, TopicSettings } from "./shared.ts";
import { type Sources, topicSource } from "./sources.ts";

/** What NTFY_TOPICS said at the last start. */
const settingsKey = "topics-in-settings";

/**
 * The topics whose messages arrive here. The list is in the database, so it comes back with a backup of
 * the den. A change of NTFY_TOPICS changes it too, but a topic that somebody has removed in the app
 * doesn't come back only because it's still named there.
 */
export class Topics {
  private system?: { driver: TopicsDriver; state: LiveState };

  constructor(
    private readonly database: Database,
    private readonly sources: Sources,
    private readonly inbox: () => Inbox,
  ) {}

  start(driver: TopicsDriver, state: LiveState, inSettings: string[]): void {
    this.system = { driver, state };
    this.takeOver(inSettings);
    this.apply();
  }

  read(): TopicSettings {
    if (!this.system) return { isSetUp: false, topics: [] };
    const { driver, state } = this.system;
    const refused = driver.refused();
    const { problem, advice } =
      state.read().connections.find(({ id }) => id === driver.id) ?? {};
    return {
      isSetUp: true,
      address: driver.address,
      ...(problem && {
        problem: advice ? `${problem} ${advice}` : problem,
      }),
      topics: this.names().map((name): Topic => {
        const lastAt = this.inbox().newestOf(topicSource(name));
        return {
          name,
          ...(lastAt && { lastAt: new Date(lastAt).toISOString() }),
          ...(refused.includes(name) && { isRefused: true }),
        };
      }),
    };
  }

  async add(name: string): Promise<void> {
    const { driver } = this.need();
    if (name === "") throw new Problem("Type the name of a topic.", 400);
    if (this.names().includes(name)) {
      throw new Problem(`SnakeDen follows ${name} already.`, 409);
    }
    await driver.checkTopic(name);
    this.insert(name);
    this.apply();
  }

  remove(name: string): void {
    this.need();
    this.database.transaction(() => {
      this.database
        .query("DELETE FROM followed_topics WHERE topic = ?")
        .run(name);
      // Whoever adds it again wants to hear from it.
      this.sources.setPush(topicSource(name), true);
    })();
    this.apply();
  }

  /** False when the den may only read this topic. */
  async sendTest(name: string): Promise<boolean> {
    const { driver } = this.need();
    if (!this.names().includes(name)) {
      throw new Problem(`SnakeDen doesn't follow ${name} anymore.`, 404);
    }
    return await driver.sendTest(name);
  }

  private need() {
    if (this.system) return this.system;
    throw new Problem("Set NTFY_URL and NTFY_TOKEN for SnakeDen first.", 409);
  }

  private names(): string[] {
    return this.database
      .query<{ topic: string }, []>(
        "SELECT topic FROM followed_topics ORDER BY added_at, rowid",
      )
      .all()
      .map(({ topic }) => topic);
  }

  private insert(name: string): void {
    this.database
      .query("INSERT OR IGNORE INTO followed_topics VALUES (?, ?)")
      .run(name, Date.now());
  }

  private apply(): void {
    const names = this.names();
    this.sources.setTopics(names);
    this.system?.driver.follow(names);
  }

  private takeOver(inSettings: string[]): void {
    const { database } = this;
    const saved = database
      .query<{ value: string }, [string]>(
        "SELECT value FROM preferences WHERE key = ?",
      )
      .get(settingsKey)?.value;
    const before = saved ? (JSON.parse(saved) as string[]) : [];
    database.transaction(() => {
      for (const name of inSettings) {
        if (!before.includes(name)) this.insert(name);
      }
      for (const name of before) {
        if (inSettings.includes(name)) continue;
        database.query("DELETE FROM followed_topics WHERE topic = ?").run(name);
      }
      database
        .query(
          "INSERT INTO preferences VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value",
        )
        .run(settingsKey, JSON.stringify(inSettings));
    })();
  }
}
