import type { Database } from "bun:sqlite";
import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { Problem } from "./drivers.ts";
import { hashOf, type KeyAnswer, type KeyRights } from "./key-text.ts";
import { LoginLimit } from "./login-limit.ts";
import type { LoginSecret } from "./login-secret.ts";

/** The key of the command line on one computer. */
export type CommandKey = {
  id: string;
  /** The name of the computer. */
  name: string;
  rights: KeyRights;
  /** ISO dates */
  addedAt: string;
  usedAt?: string;
};

/** A key as it goes to the home den. The hash opens nothing. */
export type SharedKey = {
  id: string;
  name: string;
  rights: KeyRights;
  hash: string;
  addedAt: number;
};

/** A computer that waits until somebody confirms its code. */
type Asking = {
  code: string;
  name: string;
  hash: string;
  client: string;
  expiresAt: number;
  isRefused?: true;
};

type Path = `/api/${string}`;
/**
 * All that a key opens. Whatever isn't here stays closed: other keys, the login, notifications, the
 * settings and secrets of apps, and adding or removing machines, apps and places for backups.
 */
const open: Record<KeyRights, { GET: Path[]; POST: Path[] }> = {
  look: {
    GET: [
      ...(["/api/events", "/api/operations"] as const),
      ...(["/api/apps/logs", "/api/apps/notes"] as const),
      ...(["/api/backups/list", "/api/automations/log"] as const),
    ],
    POST: [],
  },
  change: {
    GET: [],
    POST: [
      ...(["/api/apps/action", "/api/apps/undo"] as const),
      ...(["/api/vms/action", "/api/automations/run"] as const),
      "/api/automations/stop",
      ...(["/api/config/check", "/api/config/apply"] as const),
      ...(["/api/backups/run", "/api/backups/restore-app"] as const),
    ],
  },
};

const minute = 60_000;
const waitMs = 10 * minute;
/** So that a stranger can't fill the memory, or push out the computer of somebody else. */
const most = { waiting: 200, waitingOfOne: 5, keys: 100 };
const longestName = 40;
/** Without vowels, so that a code is never a word, and without what looks the same. */
const letters = "BCDFGHJKLMNPQRSTVWXZ";

type Row = {
  id: string;
  name: string;
  rights: KeyRights;
  created_at: number;
  used_at: number | null;
};

/**
 * The keys with which computers use the den from the command line. A computer makes its key itself, and
 * the den keeps only the hash of it.
 */
export class Keys {
  private readonly waiting = new Map<string, Asking>();
  private readonly tries = new LoginLimit();
  private readonly ends = new Map<string, AbortController>();

  constructor(
    private readonly database: Database,
    /** A new password ends the keys as it ends every session. */
    private readonly secret: () => LoginSecret | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  private get login(): string {
    return this.secret()?.keys ?? "";
  }

  /** Any computer can ask, so nothing that it says is shown before somebody types its code. */
  ask(
    given: { name: unknown; key: string | undefined },
    client: string,
  ): { code: string; expiresAt: string } {
    this.forgetOld();
    const name = cleanName(given.name);
    if (!name) {
      throw new Problem(
        "This computer needs a name that can be read. Give it one with --name.",
        400,
      );
    }
    if (!given.key) throw new Problem("The request has no key.", 400);
    const hash = hashOf(given.key);
    const own = [...this.waiting.values()].filter(
      (one) => one.client === client,
    );
    if (own.length >= most.waitingOfOne) this.waiting.delete(own[0]!.code);
    if (this.waiting.size >= most.waiting) {
      throw new Problem(
        "Too many computers wait for a key. Try again in a few minutes.",
        429,
      );
    }
    let code: string;
    do code = newCode();
    while (this.waiting.has(code));
    const expiresAt = this.now() + waitMs;
    this.waiting.set(code, { code, name, hash, client, expiresAt });
    return { code, expiresAt: iso(expiresAt) };
  }

  /** The computer behind a code that somebody has typed. */
  find(text: string): { code: string; name: string; expiresAt: string } {
    const { code, name, expiresAt } = this.requireWaiting(text);
    return { code, name, expiresAt: iso(expiresAt) };
  }

  allow(text: string, rights: KeyRights): CommandKey {
    const { code, name, hash } = this.requireWaiting(text);
    if (this.list().length >= most.keys) {
      throw new Problem("SnakeDen has too many keys. Remove one first.", 409);
    }
    const id = randomUUID();
    const now = this.now();
    this.database
      .query(
        "INSERT INTO command_keys (id, name, rights, key_hash, login, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, name, rights, hash, this.login, now);
    this.waiting.delete(code);
    return { id, name, rights, addedAt: iso(now) };
  }

  refuse(text: string): void {
    this.requireWaiting(text).isRefused = true;
  }

  list(): CommandKey[] {
    return this.database
      .query<Row, [string]>(
        "SELECT * FROM command_keys WHERE login = ? ORDER BY created_at DESC",
      )
      .all(this.login)
      .map(toKey);
  }

  remove(id: string): void {
    this.database.query("DELETE FROM command_keys WHERE id = ?").run(id);
    this.ends.get(id)?.abort();
    this.ends.delete(id);
  }

  /** The key that a request brings. */
  read(request: Request): CommandKey | undefined {
    const row = this.database
      .query<Row, [string, string]>(
        "SELECT * FROM command_keys WHERE key_hash = ? AND login = ?",
      )
      .get(hashOf(keyIn(request) ?? ""), this.login);
    if (!row) return undefined;
    const now = this.now();
    if (now - (row.used_at ?? 0) > minute) {
      try {
        this.database
          .query("UPDATE command_keys SET used_at = ? WHERE id = ?")
          .run(now, row.id);
      } catch {
        // A full disk must not keep anyone from looking.
      }
    }
    return toKey(row);
  }

  /** Aborts when the key is removed. */
  endOf(id: string): AbortSignal {
    let end = this.ends.get(id);
    if (!end) this.ends.set(id, (end = new AbortController()));
    return end.signal;
  }

  /** For the computer that has asked. Only it has the key, so nobody else can listen here. */
  answer(request: Request): KeyAnswer {
    this.forgetOld();
    const key = this.read(request);
    if (key) return { state: "ready", name: key.name, rights: key.rights };
    const hash = Buffer.from(hashOf(keyIn(request) ?? ""));
    const asking = this.waiting
      .values()
      .find((one) => timingSafeEqual(Buffer.from(one.hash), hash));
    if (!asking) return { state: "unknown" };
    return { state: asking.isRefused ? "refused" : "waiting" };
  }

  private requireWaiting(text: string): Asking {
    this.forgetOld();
    const now = this.now();
    if (this.tries.waitMs("all", now) > 0) {
      throw new Problem(
        "Too many wrong codes. Try again in a few minutes.",
        429,
      );
    }
    const asking = this.waiting.get(cleanCode(text));
    if (!asking || asking.isRefused) {
      this.tries.failed("all", now);
      throw new Problem(
        "No computer waits with this code. Check it, or run the command on the computer again.",
        404,
      );
    }
    this.tries.succeeded("all");
    return asking;
  }

  /** All of them, as the home den needs them. */
  export(): SharedKey[] {
    return this.database
      .query<SharedKey, [string]>(
        "SELECT id, name, rights, key_hash AS hash, created_at AS addedAt FROM command_keys WHERE login = ? ORDER BY id",
      )
      .all(this.login);
  }

  /** Takes over those of the main den, and forgets all others. */
  replace(keys: SharedKey[]): void {
    const { login } = this;
    this.database.transaction(() => {
      const wanted = new Set(keys.map(({ id }) => id));
      const known = this.database
        .query<{ id: string }, []>("SELECT id FROM command_keys")
        .all();
      for (const { id } of known) if (!wanted.has(id)) this.remove(id);
      for (const { id, name, rights, hash, addedAt } of keys) {
        this.database
          .query(
            `INSERT INTO command_keys (id, name, rights, key_hash, login, created_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET name = excluded.name, rights = excluded.rights,
              key_hash = excluded.key_hash, login = excluded.login`,
          )
          .run(id, name, rights, hash, login, addedAt);
      }
    })();
  }

  private forgetOld(): void {
    const now = this.now();
    for (const [code, { expiresAt }] of this.waiting) {
      if (expiresAt <= now) this.waiting.delete(code);
    }
  }
}

/** The key in a request. Anything else in the header may be for a proxy in front of the den. */
export const keyIn = (request: Request): string | undefined =>
  /^Bearer (snakeden_[\w-]{43})$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];

export function isOpenTo(
  rights: KeyRights,
  method: string,
  path: string,
): boolean {
  if (method !== "GET" && method !== "POST") return false;
  const all = rights === "change" ? [open.look, open.change] : [open.look];
  return all.some((one) => (one[method] as string[]).includes(path));
}

function newCode(): string {
  const text = Array.from({ length: 8 }, () => letters[randomInt(20)]).join("");
  return `${text.slice(0, 4)}-${text.slice(4)}`;
}
function cleanCode(text: string): string {
  const only = text.toUpperCase().replace(/[^A-Z]/g, "");
  return `${only.slice(0, 4)}-${only.slice(4)}`;
}

/** A stranger could have chosen it, so it has nothing in it that nobody sees. */
function cleanName(name: unknown): string {
  if (typeof name !== "string") return "";
  const seen = name
    .replace(/\s+/g, " ")
    // The last one is a sign for the blind without any dots.
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu, "");
  return [...seen.replace(/ +/g, " ").trim()].slice(0, longestName).join("");
}

const iso = (at: number) => new Date(at).toISOString();
const toKey = ({ id, name, rights, created_at, used_at }: Row): CommandKey => ({
  ...{ id, name, rights, addedAt: iso(created_at) },
  ...(used_at !== null && { usedAt: iso(used_at) }),
});
