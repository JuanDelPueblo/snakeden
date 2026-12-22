import { createHmac, timingSafeEqual } from "node:crypto";
import type { Settings } from "./settings.ts";

const cookieName = "snakeden_session";
const day = 24 * 60 * 60 * 1000;
const lifetime = 30 * day;

export type Session = {
  expiresAt: number;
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
    this.key = hmac(sessionKey, `session v1\0${password}`);
    this.password = hmac(this.key, password);
    // Without a Domain, the browser sends the cookie to this one host and not to the names below it.
    this.attributes = `Path=/; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;
  }

  passwordIsRight(attempt: string): boolean {
    return timingSafeEqual(hmac(this.key, attempt), this.password);
  }

  /** The `Set-Cookie` value for a browser that just gave the right password. */
  create(now = Date.now()): string {
    const token = this.sign(now + lifetime);
    return `${cookieName}=${token}; Max-Age=${lifetime / 1000}; ${this.attributes}`;
  }

  read(request: Request, now = Date.now()): Session | undefined {
    // Other apps on the domain can add cookies with the same name.
    const expiresAt = Math.max(
      ...cookies(request, cookieName).map((token) => this.expiry(token)),
      0,
    );
    if (expiresAt <= now) return undefined;
    const isFresh = expiresAt - now > lifetime - day;
    return isFresh ? { expiresAt } : { expiresAt, renewal: this.create(now) };
  }

  /** The `Set-Cookie` value that ends a session in one browser. */
  clear(): string {
    return `${cookieName}=; Max-Age=0; ${this.attributes}`;
  }

  private sign(expiresAt: number): string {
    const signature = hmac(this.key, String(expiresAt)).toString("base64url");
    return `${expiresAt}.${signature}`;
  }

  /** When the token ends, or 0 if this den or its twin didn't sign it. */
  private expiry(token: string): number {
    const expiresAt = Number(token.split(".")[0]);
    if (!Number.isSafeInteger(expiresAt)) return 0;
    const expected = Buffer.from(this.sign(expiresAt));
    const actual = Buffer.from(token);
    return expected.length === actual.length &&
      timingSafeEqual(expected, actual)
      ? expiresAt
      : 0;
  }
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
