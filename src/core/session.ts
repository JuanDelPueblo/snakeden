import { timingSafeEqual } from "node:crypto";
import { hmac, type LoginSecret } from "./login-secret.ts";

const cookieName = "snakeden_session";
/** The one for both dens, which the browser also sends to the names below that of the main den. */
const sharedName = "snakeden_shared";
const day = 24 * 60 * 60 * 1000;
const lifetime = 30 * day;
/** Counted from the login. Without it, a stolen cookie would work for ever. */
const longestLifetime = 180 * day;

export type Session = {
  expiresAt: number;
  /** When the password was given. It stays when the cookie is renewed, so it tells one login from another. */
  loggedInAt: number;
  /** Set when the browser should get fresh cookies, so that nobody who keeps coming back is logged out. */
  renewal?: string[];
};

/** Reads and writes the login cookie. The den keeps no list of sessions: the signature is the proof. */
export class Sessions {
  private readonly attributes: string;

  private ends = new AbortController();

  constructor(
    private readonly url: URL,
    /** Undefined for a home den that has never heard from the main one. */
    private readonly secret: () => LoginSecret | undefined,
    /** The name that both dens are below, once there are two. */
    private readonly shared: () => string | undefined = () => undefined,
  ) {
    this.attributes = `Path=/; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;
  }

  /** Aborts when no session from now is good anymore, although its time isn't over. */
  get ended(): AbortSignal {
    return this.ends.signal;
  }

  endAll(): void {
    this.ends.abort();
    this.ends = new AbortController();
  }

  /** Whether this den can tell a right password from a wrong one. */
  get isReady(): boolean {
    return this.secret() !== undefined;
  }

  passwordIsRight(attempt: string): boolean {
    const secret = this.secret();
    return (
      secret !== undefined &&
      timingSafeEqual(hmac(this.key(secret), attempt), decode(secret.password))
    );
  }

  /** The `Set-Cookie` values for a browser that just gave the right password. */
  create(now = Date.now()): string[] {
    return this.cookies(endOf(now, now), now, now);
  }

  read(request: Request, now = Date.now()): Session | undefined {
    // Other apps on the domain can add cookies with the same name.
    const own = cookies(request, cookieName);
    const both = cookies(request, sharedName);
    const [newest] = [...own, ...both]
      .flatMap((token) => this.open(token) ?? [])
      .sort((a, b) => b.expiresAt - a.expiresAt);
    if (!newest || newest.expiresAt <= now) return undefined;
    const { expiresAt, loggedInAt } = newest;
    const renewed = endOf(loggedInAt, now);
    // With a second den, one cookie has to do for both. Otherwise logging out would leave the other one in.
    const isRightKind = this.shared()
      ? both.length > 0 && own.length === 0
      : both.length === 0;
    return renewed - expiresAt < day && isRightKind
      ? { expiresAt, loggedInAt }
      : {
          ...{ expiresAt, loggedInAt },
          renewal: [
            ...this.cookies(renewed, loggedInAt, now),
            // Without a home den, nothing below this name should get it anymore.
            ...(both.length > 0 && !this.shared()
              ? [this.empty(sharedName)]
              : []),
          ],
        };
  }

  /** The `Set-Cookie` values that end a session in one browser. */
  clear(): string[] {
    // The shared one can be left from a home den that is gone, and would still open this one.
    return [this.empty(cookieName), this.empty(sharedName)];
  }

  private empty(name: string): string {
    return `${name}=; Max-Age=0; ${this.attributesOf(name)}`;
  }

  private attributesOf(name: string): string {
    // Without a Domain, the browser sends it to this one host and not to the names below it.
    return name === sharedName
      ? `Domain=${this.shared() ?? this.url.hostname}; ${this.attributes}`
      : this.attributes;
  }

  private cookies(
    expiresAt: number,
    loggedInAt: number,
    now: number,
  ): string[] {
    const secret = this.secret();
    if (!secret) return [];
    const maxAge = Math.floor((expiresAt - now) / 1000);
    const token = this.sign(secret, expiresAt, loggedInAt);
    const isShared = this.shared() !== undefined;
    const name = isShared ? sharedName : cookieName;
    return [
      `${name}=${token}; Max-Age=${maxAge}; ${this.attributesOf(name)}`,
      ...(isShared ? [this.empty(cookieName)] : []),
    ];
  }

  private sign(secret: LoginSecret, expiresAt: number, loggedInAt: number) {
    const times = `${expiresAt}.${loggedInAt}`;
    return `${times}.${hmac(this.key(secret), times).toString("base64url")}`;
  }

  /** What a token says, unless this den or its twin didn't sign it. */
  private open(token: string) {
    const secret = this.secret();
    if (!secret) return undefined;
    const [expiresAt = 0, loggedInAt = 0] = token.split(".").map(Number);
    const expected = Buffer.from(this.sign(secret, expiresAt, loggedInAt));
    const actual = Buffer.from(token);
    return expected.length === actual.length &&
      timingSafeEqual(expected, actual)
      ? { expiresAt, loggedInAt }
      : undefined;
  }

  private key({ sessions }: LoginSecret): Buffer {
    return decode(sessions);
  }
}

const decode = (text: string) => Buffer.from(text, "base64url");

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
