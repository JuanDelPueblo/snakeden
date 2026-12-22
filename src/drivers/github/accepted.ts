import type { Database } from "bun:sqlite";
import type { ProposedUpdate } from "../../core/drivers.ts";

export type Proposal = {
  update: ProposedUpdate;
  notes?: string;
  /** For settings that were changed here: when that began. */
  savedAt?: number;
  /** For those too: the `contentId` that each file had before, which tells when someone takes them back. */
  before?: Record<string, string>;
};

/**
 * The versions that someone accepted and whose app may not run them yet. An entry is written before
 * the request to GitHub, because the den or the connection can end before the answer.
 */
export class Accepted {
  constructor(private readonly database: Database) {}

  all(): (Proposal & { mergedAt: number | null })[] {
    return this.database
      .query<{ merged_at: number | null; content: string }, []>(
        "SELECT merged_at, content FROM accepted_updates",
      )
      .all()
      .map(({ merged_at, content }) => ({
        ...(JSON.parse(content) as Proposal),
        mergedAt: merged_at,
      }));
  }

  get(id: string) {
    return this.all().find(({ update }) => update.id === id);
  }

  begin(proposal: Proposal): void {
    // Waits for the disk. A power cut could undo this otherwise, but not what GitHub does next.
    this.database.run("PRAGMA synchronous = FULL");
    try {
      this.database
        .query(
          "INSERT OR REPLACE INTO accepted_updates (id, content) VALUES (?, ?)",
        )
        .run(proposal.update.id, JSON.stringify(proposal));
    } finally {
      this.database.run("PRAGMA synchronous = NORMAL");
    }
  }

  merged(id: string): void {
    this.database
      .query("UPDATE accepted_updates SET merged_at = ? WHERE id = ?")
      .run(Date.now(), id);
  }

  remove(id: string): void {
    this.database.query("DELETE FROM accepted_updates WHERE id = ?").run(id);
  }
}
