import { createHash } from "node:crypto";

/** What the den and the command line of another computer both know about a key. */

/** "look" can only read. */
export const keyRights = ["look", "change"] as const;
export type KeyRights = (typeof keyRights)[number];

/** What a computer that wants a key hears. */
export type KeyAnswer =
  | { state: "waiting" | "refused" | "unknown" }
  | { state: "ready"; name: string; rights: KeyRights };

export const newKey = (): string =>
  `snakeden_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;

/** All that the den ever keeps of a key. */
export const hashOf = (key: string): string =>
  createHash("sha256").update(key).digest("base64url");
