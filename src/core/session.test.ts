import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { loginSecret } from "./login-secret.ts";
import { Sessions } from "./session.ts";

const day = 24 * 60 * 60 * 1000;
const settings = {
  url: new URL("https://den.example.com"),
  password: "correct horse battery",
  sessionKey: "k".repeat(32),
};
const make = (options: typeof settings, shared?: string) =>
  new Sessions(
    options.url,
    () => loginSecret(options),
    () => shared,
  );
const sessions = make(settings);

const tokenOf = ([setCookie = ""]: string[]) => setCookie.split(";")[0]!;
const withCookie = (cookie: string) =>
  new Request("https://den.example.com/", { headers: { cookie } });

test("a session lasts 30 days and is renewed while it is used", () => {
  const start = Date.now();
  const request = withCookie(tokenOf(sessions.create(start)));

  expect(sessions.read(request, start)?.renewal).toBeUndefined();
  const later = sessions.read(request, start + 2 * day);
  expect(later?.renewal).toBeDefined();
  expect(sessions.read(request, start + 30 * day)).toBeUndefined();

  const renewed = withCookie(tokenOf(later!.renewal!));
  expect(sessions.read(renewed, start + 31 * day)).toBeDefined();
});

test("a session ends 180 days after the login, however much it is used", () => {
  const start = Date.now();
  let cookie = sessions.create(start);
  let days = 0;
  for (; days < 400; days++) {
    const now = start + days * day;
    const session = sessions.read(withCookie(tokenOf(cookie)), now);
    if (!session) break;
    cookie = session.renewal ?? cookie;
    // The browser must not keep the cookie for longer than the session.
    const maxAge = Number(
      /Max-Age=(\d+)/.exec(session.renewal?.[0] ?? "")?.[1] ?? 0,
    );
    expect(now + maxAge * 1000).toBeLessThanOrEqual(start + 180 * day);
  }
  expect(days).toBe(180);
});

test("a forged or changed token is refused", () => {
  const token = tokenOf(sessions.create());
  const [expiresAt, loggedInAt, signature] = token.split("=")[1]!.split(".");
  const far = Date.now() + 365 * day;
  const guess = createHmac("sha256", settings.sessionKey)
    .update(`${far}.${far}`)
    .digest("base64url");
  const name = "snakeden_session";
  for (const forged of [
    `${name}=${far}.${loggedInAt}.${signature}`,
    `${name}=${expiresAt}.${far}.${signature}`,
    `${name}=${far}.${far}.${guess}`,
    `${name}=${far}.${far}.`,
    `${name}=${far}.${far}`,
    `${name}=${far}`,
    `${name}=${expiresAt}.${signature}`,
    `${name}=Infinity.${loggedInAt}.${signature}`,
    `${name}=NaN.NaN.${signature}`,
    `${name}=..${signature}`,
    `${name}=`,
    token.slice(0, -1),
    `${token}A`,
    // The number reads the same, the text doesn't.
    token.replace("=", "=0"),
    token.replace(name, "other"),
  ]) {
    expect(sessions.read(withCookie(forged))).toBeUndefined();
  }
});

test("a new password or a new key ends every session", () => {
  const request = withCookie(tokenOf(sessions.create()));
  for (const change of [
    { password: "another long password" },
    { sessionKey: "x".repeat(32) },
  ]) {
    const changed = make({ ...settings, ...change });
    expect(changed.read(request)).toBeUndefined();
  }
});

test("a second den with the same key accepts the session, also next to a stranger's cookie", () => {
  const second = make({
    ...settings,
    url: new URL("https://home.den.example.com"),
  });
  const token = tokenOf(sessions.create());
  const cookies = `snakeden_session=made-up; ${token}; snakeden_session=1.x`;
  expect(second.read(withCookie(cookies))).toBeDefined();
});

test("with a home den, one cookie is good for both and goes with one logout", () => {
  const shared = "den.example.com";
  const main = make(settings, shared);
  const home = make(
    { ...settings, url: new URL("https://home.den.example.com") },
    shared,
  );
  const [cookie = "", old = ""] = main.create();
  expect(cookie).toContain("; Domain=den.example.com;");
  expect(old).toStartWith("snakeden_session=; Max-Age=0; Path=/");
  const request = withCookie(tokenOf([cookie]));
  expect(home.read(request)?.renewal).toBeUndefined();
  expect(home.clear().join("\n")).toContain(
    "snakeden_shared=; Max-Age=0; Domain=den.example.com;",
  );

  // Whoever was logged in before gets the new cookie, and the old one once the home den is gone.
  const before = withCookie(tokenOf(sessions.create()));
  expect(main.read(before)?.renewal?.[0]).toStartWith("snakeden_shared=");
  const afterwards = sessions.read(request)!.renewal!;
  expect(afterwards[0]).toStartWith("snakeden_session=");
  const gone = "snakeden_shared=; Max-Age=0; Domain=den.example.com;";
  expect(afterwards[1]).toStartWith(gone);
  // Logging out before any of that must not leave the shared one behind.
  expect(sessions.clear()[1]).toStartWith(gone);
});

test("a session of a passkey ends with it, and those of the password stay", () => {
  const passkeys = new Set(["phone", "laptop"]);
  const make = (url = settings.url) =>
    new Sessions(
      ...([url, () => loginSecret(settings), () => "den.example.com"] as const),
      (id) => passkeys.has(id),
    );
  const [main, home] = [make(), make(new URL("https://home.den.example.com"))];
  const start = Date.now();
  const byPasskey = withCookie(tokenOf(main.create(start, "phone")));
  const others = [
    withCookie(tokenOf(main.create(start, "laptop"))),
    withCookie(tokenOf(main.create(start))),
  ];
  expect(main.read(byPasskey)).toMatchObject({ passkey: "phone" });
  expect(main.read(others[1]!)?.passkey).toBeUndefined();
  // A renewed one still belongs to it.
  const later = start + 2 * day;
  const { renewal } = main.read(byPasskey, later)!;
  const renewed = withCookie(tokenOf(renewal!));
  expect(main.read(renewed, later)).toMatchObject({ passkey: "phone" });

  const ends = [byPasskey, ...others].map((one) => main.endOf(main.read(one)!));
  passkeys.delete("phone");
  main.endPasskey("phone");
  expect(ends.map(({ aborted }) => aborted)).toEqual([true, false, false]);
  for (const den of [main, home]) {
    expect(den.read(byPasskey)).toBeUndefined();
    expect(den.read(renewed, later)).toBeUndefined();
    for (const one of others) expect(den.read(one)).toBeDefined();
  }
  // Next to a session that still counts, it changes nothing.
  const cookie = [others[1]!, renewed]
    .map((one) => one.headers.get("cookie"))
    .join("; ");
  expect(main.read(withCookie(cookie), later)).toBeDefined();
  main.endAll();
  expect(ends.every(({ aborted }) => aborted)).toBeTrue();
});

test("nobody can turn the session of a passkey into one of the password", () => {
  const dens = new Sessions(
    ...([settings.url, () => loginSecret(settings), () => undefined] as const),
    (id) => id === "laptop",
  );
  const token = tokenOf(dens.create(Date.now(), "phone"));
  const [expiresAt, loggedInAt, , signature] = token.split(".");
  for (const forged of [
    `${expiresAt}.${loggedInAt}.${signature}`,
    `${expiresAt}.${loggedInAt}..${signature}`,
    `${expiresAt}.${loggedInAt}.laptop.${signature}`,
    `${expiresAt}.${loggedInAt}.phone.laptop.${signature}`,
    token,
  ]) {
    expect(dens.read(withCookie(forged))).toBeUndefined();
  }
});

test("the cookie goes back to the den's own host and to no other", () => {
  const attributes = ([setCookie = ""]: string[]) =>
    setCookie.toLowerCase().split("; ").slice(1);
  // At the top of a domain, a cookie for the whole domain would reach every app on it.
  for (const url of ["https://example.com", "https://den.example.com"]) {
    const dens = make({ ...settings, url: new URL(url) });
    // What clears the shared cookie has to name the domain, and sets nothing.
    for (const cookie of [dens.create(), dens.clear()]) {
      expect(attributes(cookie).join()).not.toContain("domain");
      expect(attributes(cookie)).toContain("httponly");
      expect(attributes(cookie)).toContain("samesite=lax");
      expect(attributes(cookie)).toContain("secure");
    }
  }
  const local = new URL("http://localhost:4400");
  const cookie = make({ ...settings, url: local }).create();
  expect(attributes(cookie)).not.toContain("secure");
});
