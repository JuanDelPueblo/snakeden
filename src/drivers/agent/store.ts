import type { Database } from "bun:sqlite";

export type MachineRow = {
  id: string;
  name: string;
  /** Null when the den has a new key. */
  agentKey: string | null;
  restarting: Restarting | null;
};

export type Invited = {
  machineId: string;
  name: string;
  /** In milliseconds */
  expiresAt: number;
  /** The public key that used it. */
  usedBy: string | null;
};

/** What a den needs to know when another one began the restart. */
export type Restarting = {
  /** The run of the machine that ends. */
  bootId: string;
  /** The request at the agent. */
  job: string;
  apps: { id: string; name: string }[];
};

type RawMachine = Omit<MachineRow, "restarting"> & {
  restarting: string | null;
};

export type Refusal = "unknown" | "expired" | "used" | "key-taken";

const invitationColumns =
  "machine_id AS machineId, name, expires_at AS expiresAt, used_by AS usedBy";

/** The keys of agents and the invitations. It has only public keys and hashes. */
export class MachineStore {
  constructor(private readonly database: Database) {}

  machines(): MachineRow[] {
    return this.database
      .query<RawMachine, []>(
        "SELECT id, name, agent_key AS agentKey, restarting FROM machines ORDER BY joined_at, id",
      )
      .all()
      .map((row) => ({
        ...row,
        agentKey: row.agentKey && isKey(row.agentKey) ? row.agentKey : null,
        restarting: row.restarting && JSON.parse(row.restarting),
      }));
  }

  hasKeys(): boolean {
    return this.machines().some(({ agentKey }) => agentKey !== null);
  }

  /** No machine can connect anymore, and each has to be set up again. */
  dropKeys(): void {
    this.database.transaction(() => {
      this.database.run(
        // No key can look like this.
        "UPDATE machines SET agent_key = 'none ' || id, restarting = NULL",
      );
      this.database.run("DELETE FROM invitations");
    })();
  }

  keyOf(id: string): string | undefined {
    const key = this.database
      .query<{ agentKey: string }, [string]>(
        "SELECT agent_key AS agentKey FROM machines WHERE id = ?",
      )
      .get(id)?.agentKey;
    return key && isKey(key) ? key : undefined;
  }

  /** Whether anybody has ever begun to use agents here. */
  isInUse(now: number): boolean {
    return (
      this.database
        .query(
          `SELECT 1 FROM machines
          UNION ALL SELECT 1 FROM invitations WHERE expires_at > ? LIMIT 1`,
        )
        .get(now) !== null
    );
  }

  /** Ends the invitation before for the same machine. */
  invite(
    keyHash: string,
    {
      machineId,
      name,
      expiresAt,
    }: Pick<Invited, "machineId" | "name" | "expiresAt">,
    now: number,
  ): void {
    this.database.transaction(() => {
      this.database
        .query("DELETE FROM invitations WHERE machine_id = ? OR expires_at < ?")
        .run(machineId, now);
      this.database
        .query(
          "INSERT INTO invitations (key_hash, machine_id, name, expires_at) VALUES (?, ?, ?, ?)",
        )
        .run(keyHash, machineId, name, expiresAt);
    })();
  }

  invitation(keyHash: string): Invited | undefined {
    return (
      this.database
        .query<Invited, [string]>(
          `SELECT ${invitationColumns} FROM invitations WHERE key_hash = ?`,
        )
        .get(keyHash) ?? undefined
    );
  }

  /** Uses up the invitation and stores the machine. Both happen, or neither does. */
  join(
    keyHash: string,
    agentKey: string,
    now: number,
  ): { machineId: string } | { refusal: Refusal } {
    return this.database
      .transaction(() => {
        const invited = this.invitation(keyHash);
        if (!invited) return { refusal: "unknown" as const };
        const { machineId, name, expiresAt, usedBy } = invited;
        if (now >= expiresAt) return { refusal: "expired" as const };
        if (usedBy !== null && usedBy !== agentKey) {
          return { refusal: "used" as const };
        }
        const other = this.database
          .query("SELECT 1 FROM machines WHERE agent_key = ? AND id <> ?")
          .get(agentKey, machineId);
        if (other) return { refusal: "key-taken" as const };
        this.database
          .query("UPDATE invitations SET used_by = ? WHERE key_hash = ?")
          .run(agentKey, keyHash);
        this.database
          .query(
            `INSERT INTO machines (id, name, agent_key, joined_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET name = excluded.name, agent_key = excluded.agent_key`,
          )
          .run(machineId, name, agentKey, now);
        return { machineId };
      })
      .immediate();
  }

  /** Stores the key of a machine without an invitation. Whoever calls this knows that it's the right one. */
  admit(
    { id, name, agentKey }: { id: string; name: string; agentKey: string },
    now: number,
  ): void {
    this.database
      .query(
        `INSERT INTO machines (id, name, agent_key, joined_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET agent_key = excluded.agent_key`,
      )
      .run(id, name, agentKey, now);
  }

  setRestarting(id: string, restarting: Restarting | null): void {
    this.database
      .query("UPDATE machines SET restarting = ? WHERE id = ?")
      .run(restarting && JSON.stringify(restarting), id);
  }

  /** Clears only the note of that restart, not one that another change wrote meanwhile. */
  clearRestarting(id: string, job: string): void {
    this.database
      .query(
        `UPDATE machines SET restarting = NULL
        WHERE id = ? AND json_extract(restarting, '$.job') = ?`,
      )
      .run(id, job);
  }

  /** From now on, neither its key nor a command for it works. */
  remove(id: string): void {
    this.database.transaction(() => {
      this.database.query("DELETE FROM machines WHERE id = ?").run(id);
      this.database
        .query("DELETE FROM invitations WHERE machine_id = ?")
        .run(id);
    })();
  }
}

const isKey = (value: string) => !value.includes(" ");
