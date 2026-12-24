import type { Database } from "bun:sqlite";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Problem } from "./drivers.ts";
import {
  algorithms,
  checkLogin,
  type Expected,
  type PublicKey,
  readNewPasskey,
  WebAuthnError,
} from "./webauthn.ts";

/** What the app shows of a passkey. */
export type Passkey = {
  id: string;
  name: string;
  /** ISO dates */
  addedAt: string;
  usedAt?: string;
  /** Set when it belongs to an address that the den had before. It opens nothing here. */
  otherHost?: string;
  /** Whether the session of the request was opened with it. */
  isOwn?: boolean;
};

/** What a browser needs to make a passkey. The rest is the same everywhere, and the app knows it. */
export type NewPasskeyRequest = {
  challenge: string;
  rpId: string;
  algorithms: number[];
  /** The ones that are there. A device makes no second one next to its own. */
  known: string[];
};

/** What a browser needs to log in with one. It isn't told which ones exist. */
export type PasskeyRequest = { challenge: string; rpId: string };

/** One as it goes to the home den. Nobody can log in with it. */
export type SharedPasskey = {
  id: string;
  name: string;
  /** As JSON. */
  publicKey: string;
  addedAt: number;
};

type Row = {
  id: string;
  host: string;
  name: string;
  public_key: string;
  counter: number;
  created_at: number;
  used_at: number | null;
};
type Purpose = "add" | "log in";

const minute = 60_000;
/** Longer than anybody looks for their security key. The app gets a new one before that. */
export const challengeMs = 15 * minute;
const longestName = 40;
/** More only make the list hard to read. */
const most = 50;

/**
 * The passkeys that open this den. They belong to a host, and also work for the names below it, so the home
 * den at `home.den.example.com` takes those of `den.example.com`. Each den counts by itself how often one
 * was used.
 */
export class Passkeys {
  /** Hears of each one that is gone. */
  whenRemoved = (_: string) => {};
  private readonly rpId: string;
  private readonly origin: string;
  /** With every start of the den, the open challenges end. */
  private readonly key = randomBytes(32);
  /** The challenges that have opened something, with their own end. Until then, they stay here. */
  private readonly used = new Map<string, number>();

  constructor(
    private readonly database: Database,
    { url, rpId = url.hostname }: { url: URL; rpId?: string },
    private readonly now: () => number = Date.now,
  ) {
    this.rpId = rpId;
    this.origin = url.origin;
  }

  /** Also those of another host, so that people can remove them. */
  list(own?: string): Passkey[] {
    return this.database
      .query<Row, []>("SELECT * FROM passkeys ORDER BY created_at DESC, id")
      .all()
      .map((row) => ({
        ...this.describe(row),
        ...(row.id === own && { isOwn: true }),
      }));
  }

  /** Whether one of them opens this den. */
  has(id: string): boolean {
    return this.find(id)?.host === this.rpId;
  }

  /**
   * Only for somebody who has just proved that they know the password. The name is checked here already,
   * because afterwards the device has the passkey.
   */
  beginAdd(name: string): NewPasskeyRequest {
    cleanName(name);
    const rows = this.rows();
    if (rows.length >= most) {
      throw new Problem(
        "SnakeDen has too many passkeys. Remove one first.",
        409,
      );
    }
    return {
      ...{ challenge: this.newChallenge("add"), rpId: this.rpId, algorithms },
      known: rows.map(({ id }) => id),
    };
  }

  add(
    name: string,
    answer: { clientData: Uint8Array; attestation: Uint8Array },
  ): Passkey {
    const { id, publicKey, counter } = this.explain(
      "This passkey couldn't be added. Try again.",
      400,
      () => this.once("add", (expected) => readNewPasskey(answer, expected)),
    );
    if (this.find(id)) {
      throw new Problem("SnakeDen has this passkey already.", 409);
    }
    const now = this.now();
    this.database
      .query("INSERT INTO passkeys VALUES (?, ?, ?, ?, ?, ?, NULL)")
      .run(
        ...([id, this.rpId, cleanName(name)] as const),
        ...([JSON.stringify(publicKey), counter, now] as const),
      );
    return this.describe(this.find(id)!);
  }

  rename(id: string, name: string): void {
    this.require(id);
    this.database
      .query("UPDATE passkeys SET name = ? WHERE id = ?")
      .run(cleanName(name), id);
  }

  remove(id: string): void {
    this.database.query("DELETE FROM passkeys WHERE id = ?").run(id);
    this.whenRemoved(id);
  }

  /** Undefined when there is none, so that the login doesn't offer what can't work. */
  beginLogin(): PasskeyRequest | undefined {
    if (this.rows().length === 0) return undefined;
    return { challenge: this.newChallenge("log in"), rpId: this.rpId };
  }

  /** Throws a `Problem` unless the holder of one of the passkeys has answered. */
  logIn(answer: {
    id: string;
    clientData: Uint8Array;
    authenticatorData: Uint8Array;
    signature: Uint8Array;
  }): void {
    const row = this.find(answer.id);
    if (row?.host !== this.rpId) {
      throw new Problem(
        "SnakeDen doesn't have this passkey anymore. Use your password, and delete the passkey on your device.",
        401,
      );
    }
    const known = {
      publicKey: JSON.parse(row.public_key) as PublicKey,
      counter: row.counter,
    };
    const { counter } = this.explain(
      "That passkey didn't work. Try again, or use your password.",
      401,
      () =>
        this.once("log in", (expected) => checkLogin(answer, known, expected)),
    );
    try {
      this.database
        .query("UPDATE passkeys SET counter = ?, used_at = ? WHERE id = ?")
        .run(counter, this.now(), row.id);
    } catch {
      // A full disk must not keep anyone out.
    }
  }

  /** All of them, as the home den needs them. */
  export(): SharedPasskey[] {
    return this.database
      .query<SharedPasskey, [string]>(
        "SELECT id, name, public_key AS publicKey, created_at AS addedAt FROM passkeys WHERE host = ? ORDER BY id",
      )
      .all(this.rpId);
  }

  /** Takes over those of the main den, and forgets all others. */
  replace(passkeys: SharedPasskey[]): void {
    this.database.transaction(() => {
      const wanted = new Set(passkeys.map(({ id }) => id));
      for (const { id } of this.list()) if (!wanted.has(id)) this.remove(id);
      for (const { id, name, publicKey, addedAt } of passkeys) {
        this.database
          .query(
            `INSERT INTO passkeys VALUES (?, ?, ?, ?, 0, ?, NULL)
            ON CONFLICT (id) DO UPDATE SET host = excluded.host, name = excluded.name,
              public_key = excluded.public_key`,
          )
          .run(id, this.rpId, name, publicKey, addedAt);
      }
    })();
  }

  /** Those that open this den. */
  private rows(): Row[] {
    return this.database
      .query<Row, [string]>("SELECT * FROM passkeys WHERE host = ?")
      .all(this.rpId);
  }

  private describe({ id, name, host, created_at, used_at }: Row): Passkey {
    return {
      ...{ id, name, addedAt: iso(created_at) },
      ...(used_at !== null && { usedAt: iso(used_at) }),
      ...(host !== this.rpId && { otherHost: host }),
    };
  }

  private find(id: string): Row | null {
    return this.database
      .query<Row, [string]>("SELECT * FROM passkeys WHERE id = ?")
      .get(id);
  }

  private require(id: string): Row {
    const row = this.find(id);
    if (row) return row;
    throw new Problem("This passkey doesn't exist anymore.", 404);
  }

  /**
   * The den keeps no list of the challenges that are open, or a stranger could fill its memory with them.
   * The signature says that they come from here, when they end and what for.
   */
  private newChallenge(purpose: Purpose): string {
    const start = Buffer.alloc(24);
    start.writeDoubleBE(this.now() + challengeMs);
    randomBytes(16).copy(start, 8);
    const sign = this.sign(purpose, start);
    return Buffer.concat([start, sign]).toString("base64url");
  }

  private sign(purpose: Purpose, start: Uint8Array): Buffer {
    return createHmac("sha256", this.key)
      .update(`${purpose}\0`)
      .update(start)
      .digest();
  }

  private isOpen(purpose: Purpose, challenge: string): boolean {
    const bytes = Buffer.from(challenge, "base64url");
    // One spelling, or the same challenge would count twice.
    if (bytes.length !== 56 || bytes.toString("base64url") !== challenge) {
      return false;
    }
    const start = bytes.subarray(0, 24);
    return (
      timingSafeEqual(this.sign(purpose, start), bytes.subarray(24)) &&
      endOf(challenge) > this.now() &&
      !this.used.has(challenge)
    );
  }

  /** Whatever worked with a challenge can't be repeated with it. */
  private once<T>(purpose: Purpose, work: (expected: Expected) => T): T {
    let used: string | undefined;
    const result = work({
      ...{ origin: this.origin, rpId: this.rpId },
      isOwnChallenge: (challenge) => {
        if (!this.isOpen(purpose, challenge)) return false;
        used = challenge;
        return true;
      },
    });
    const now = this.now();
    for (const [challenge, end] of this.used) {
      if (end <= now) this.used.delete(challenge);
    }
    if (used) this.used.set(used, endOf(used));
    return result;
  }

  private explain<T>(sentence: string, status: number, work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (!(error instanceof WebAuthnError)) throw error;
      console.error(`A passkey was refused: ${error.message}`);
      throw new Problem(sentence, status, { cause: error });
    }
  }
}

/** Without signs that nobody sees, as people type names. */
function cleanName(name: string): string {
  const clean = name
    .replace(/\s+/g, " ")
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "")
    .trim();
  if (!clean) throw new Problem("Give the passkey a name.", 400);
  if ([...clean].length > longestName) {
    throw new Problem(
      `That name is too long. Use ${longestName} characters or fewer.`,
      400,
    );
  }
  return clean;
}

/** When a challenge ends, by the clock of its start. */
const endOf = (challenge: string) =>
  Buffer.from(challenge, "base64url").readDoubleBE();
const iso = (at: number) => new Date(at).toISOString();
