import { createHmac, timingSafeEqual } from "node:crypto";
import type { Settings } from "./settings.ts";

const cookieName = "snakeden_session";
const day = 24 * 60 * 60 * 1000;
const lifetime = 30 * day;
/** Counted from the login. Without it, a stolen cookie would work for ever. */
const longestLifetime = 180 * day;

export type Session = {
  expiresAt: number;
  /** When the password was given. It stays when the cookie is renewed, so it tells one login from another. */
  loggedInAt: number;
  /** Set when the browser should get a fresh cookie, so that nobody who keeps coming back is logged out. */
  renewal?: string;
};

/** Reads and writes the login cookie. The den keeps no list of sessions: the signature is the proof. */
export class Sessions {
  private readonly key: Buffer;
  private readonly password: Buffer;
  private readonly attributes: string;

  constructor({
    url,
    password,
    sessionKey,
  }: Pick<Settings, "url" | "password" | "sessionKey">) {
    // With the password in the key, a new password ends every session.
    this.key = hmac(sessionKey, `session v2\0${password}`);
    this.password = hmac(this.key, password);
    // Without a Domain, the browser sends the cookie to this one host and not to the names below it.
    this.attributes = `Path=/; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;
  }

  passwordIsRight(attempt: string): boolean {
    return timingSafeEqual(hmac(this.key, attempt), this.password);
  }

  /** The `Set-Cookie` value for a browser that just gave the right password. */
  create(now = Date.now()): string {
    return this.cookie(endOf(now, now), now, now);
  }

  read(request: Request, now = Date.now()): Session | undefined {
    // Other apps on the domain can add cookies with the same name.
    const [newest] = cookies(request, cookieName)
      .flatMap((token) => this.open(token) ?? [])
      .sort((a, b) => b.expiresAt - a.expiresAt);
    if (!newest || newest.expiresAt <= now) return undefined;
    const { expiresAt, loggedInAt } = newest;
    const renewed = endOf(loggedInAt, now);
    return renewed - expiresAt < day
      ? { expiresAt, loggedInAt }
      : {
          expiresAt,
          loggedInAt,
          renewal: this.cookie(renewed, loggedInAt, now),
        };
  }

  /** The `Set-Cookie` value that ends a session in one browser. */
  clear(): string {
    return `${cookieName}=; Max-Age=0; ${this.attributes}`;
  }

  private cookie(expiresAt: number, loggedInAt: number, now: number): string {
    const maxAge = Math.floor((expiresAt - now) / 1000);
    return `${cookieName}=${this.sign(expiresAt, loggedInAt)}; Max-Age=${maxAge}; ${this.attributes}`;
  }

  private sign(expiresAt: number, loggedInAt: number): string {
    const times = `${expiresAt}.${loggedInAt}`;
    return `${times}.${hmac(this.key, times).toString("base64url")}`;
  }

  /** What a token says, unless this den or its twin didn't sign it. */
  private open(token: string) {
    const [expiresAt = 0, loggedInAt = 0] = token.split(".").map(Number);
    const expected = Buffer.from(this.sign(expiresAt, loggedInAt));
    const actual = Buffer.from(token);
    return expected.length === actual.length &&
      timingSafeEqual(expected, actual)
      ? { expiresAt, loggedInAt }
      : undefined;
  }
}

function endOf(loggedInAt: number, now: number): number {
  return Math.min(now + lifetime, loggedInAt + longestLifetime);
}

function cookies(request: Request, name: string): string[] {
  return (request.headers.get("cookie") ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${name}=`))
    .map((pair) => pair.slice(name.length + 1));
}

function hmac(key: string | Buffer, text: string): Buffer {
  return createHmac("sha256", key).update(text).digest();
}
