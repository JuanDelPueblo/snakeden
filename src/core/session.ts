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
  private readonly host: string;
  private readonly attributes: string;

  constructor({
    url,
    password,
    sessionKey,
  }: Pick<Settings, "url" | "password" | "sessionKey">) {
    // With the password in the key, a new password ends every session.
    this.key = hmac(sessionKey, `session v1\0${password}`);
    this.password = hmac(this.key, password);
    this.host = url.hostname;
    this.attributes = `Path=/; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;
  }

  passwordIsRight(attempt: string): boolean {
    return timingSafeEqual(hmac(this.key, attempt), this.password);
  }

  /** The `Set-Cookie` value for a browser that just gave the right password. */
  create(now = Date.now()): string {
    const token = this.sign(now + lifetime);
    return `${cookieName}=${token}; Max-Age=${lifetime / 1000}${domain(this.host)}; ${this.attributes}`;
  }

  read(request: Request, now = Date.now()): Session | undefined {
    // A second den and other apps on the domain can add cookies with the same name.
    const expiresAt = Math.max(
      ...cookies(request, cookieName).map((token) => this.expiry(token)),
      0,
    );
    if (expiresAt <= now) return undefined;
    const isFresh = expiresAt - now > lifetime - day;
    return isFresh ? { expiresAt } : { expiresAt, renewal: this.create(now) };
  }

  /**
   * The `Set-Cookie` values that end a session. The cookie may come from a den one name up, so this
   * clears it there too.
   */
  clear(): string[] {
    const expired = `${cookieName}=; Max-Age=0`;
    const domains = [""];
    for (
      let name = this.host;
      domain(name) !== "";
      name = name.slice(name.indexOf(".") + 1)
    ) {
      domains.push(domain(name));
    }
    return domains.map((part) => `${expired}${part}; ${this.attributes}`);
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

/** Browsers refuse a Domain that is an IP address or a single name such as localhost. */
function domain(host: string): string {
  const isAddress = /^[\d.]+$/.test(host) || host.startsWith("[");
  return isAddress || !host.includes(".") ? "" : `; Domain=${host}`;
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
