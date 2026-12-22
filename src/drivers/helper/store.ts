import type { Database } from "bun:sqlite";

/** A machine that has a helper. `name` is null for one from the machine list. */
export type MachineRow = {
  id: string;
  name: string | null;
  helperKey: string;
  restarting: Restarting | null;
};

export type Invited = {
  machineId: string;
  /** Null as above. */
  name: string | null;
  /** In milliseconds */
  expiresAt: number;
  /** The public key that used it. */
  usedBy: string | null;
};

/** What a den needs to know when another one began the restart. */
export type Restarting = {
  /** The run of the machine that ends. */
  bootId: string;
  /** The request at the helper. */
  job: string;
  apps: { id: string; name: string }[];
};

type RawMachine = Omit<MachineRow, "restarting"> & {
  restarting: string | null;
};

export type Refusal = "unknown" | "expired" | "used" | "key-taken";

const invitationColumns =
  "machine_id AS machineId, name, expires_at AS expiresAt, used_by AS usedBy";

/** The keys of helpers and the invitations. It has only public keys and hashes. */
export class MachineStore {
  constructor(private readonly database: Database) {}

  machines(): MachineRow[] {
    return this.database
      .query<RawMachine, []>(
        "SELECT id, name, helper_key AS helperKey, restarting FROM machines ORDER BY joined_at, id",
      )
      .all()
      .map((row) => ({
        ...row,
        restarting: row.restarting && JSON.parse(row.restarting),
      }));
  }

  keyOf(id: string): string | undefined {
    return this.database
      .query<{ helperKey: string }, [string]>(
        "SELECT helper_key AS helperKey FROM machines WHERE id = ?",
      )
      .get(id)?.helperKey;
  }

  /** Whether anybody has ever begun to use helpers here. */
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
    helperKey: string,
    now: number,
  ): { machineId: string } | { refusal: Refusal } {
    return this.database
      .transaction(() => {
        const invited = this.invitation(keyHash);
        if (!invited) return { refusal: "unknown" as const };
        const { machineId, name, expiresAt, usedBy } = invited;
        if (now >= expiresAt) return { refusal: "expired" as const };
        if (usedBy !== null && usedBy !== helperKey) {
          return { refusal: "used" as const };
        }
        const other = this.database
          .query("SELECT 1 FROM machines WHERE helper_key = ? AND id <> ?")
          .get(helperKey, machineId);
        if (other) return { refusal: "key-taken" as const };
        this.database
          .query("UPDATE invitations SET used_by = ? WHERE key_hash = ?")
          .run(helperKey, keyHash);
        this.database
          .query(
            `INSERT INTO machines (id, name, helper_key, joined_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET name = excluded.name, helper_key = excluded.helper_key`,
          )
          .run(machineId, name, helperKey, now);
        return { machineId };
      })
      .immediate();
  }

  setRestarting(id: string, restarting: Restarting | null): void {
    this.database
      .query("UPDATE machines SET restarting = ? WHERE id = ?")
      .run(restarting && JSON.stringify(restarting), id);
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
