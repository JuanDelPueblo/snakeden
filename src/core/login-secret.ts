import { createHmac } from "node:crypto";
import type { Settings } from "./settings.ts";

/**
 * All that a den needs to know who may log in, without the password itself. The home den gets the same from
 * the main den, so one login is good for both.
 */
export type LoginSecret = {
  /** Signs the sessions. */
  sessions: string;
  /** What the right password becomes with that key. */
  password: string;
  /** Stands for the password where keys of the command line are kept. */
  keys: string;
};

export function loginSecret({
  password,
  sessionKey,
}: Pick<Settings, "password" | "sessionKey">): LoginSecret {
  // With the password in the key, a new password ends every session.
  const sessions = hmac(sessionKey, `session v2\0${password}`);
  return {
    sessions: sessions.toString("base64url"),
    password: hmac(sessions, password).toString("base64url"),
    keys: hmac(sessionKey, `command keys v1\0${password}`).toString(
      "base64url",
    ),
  };
}

/** Names the login without telling anything about it. What was made under another one isn't valid anymore. */
export const loginMark = ({ sessions }: LoginSecret): string =>
  hmac(sessions, "home den v1").toString("base64url");

export const hmac = (key: string | Buffer, text: string): Buffer =>
  createHmac("sha256", key).update(text).digest();
