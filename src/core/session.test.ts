import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Sessions } from "./session.ts";

const day = 24 * 60 * 60 * 1000;
const settings = {
  url: new URL("https://den.example.com"),
  password: "correct horse battery",
  sessionKey: "k".repeat(32),
};
const sessions = new Sessions(settings);

const tokenOf = (setCookie: string) => setCookie.split(";")[0]!;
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

test("a forged or changed token is refused", () => {
  const token = tokenOf(sessions.create());
  const [, signature] = token.split(".");
  const far = Date.now() + 365 * day;
  const guess = createHmac("sha256", settings.sessionKey)
    .update(String(far))
    .digest("base64url");
  const name = "snakeden_session";
  for (const forged of [
    `${name}=${far}.${signature}`,
    `${name}=${far}.${guess}`,
    `${name}=${far}.`,
    `${name}=${far}`,
    `${name}=Infinity.${signature}`,
    `${name}=NaN.${signature}`,
    `${name}=.${signature}`,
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
    const changed = new Sessions({ ...settings, ...change });
    expect(changed.read(request)).toBeUndefined();
  }
});

test("a second den with the same key accepts the session, also next to a stranger's cookie", () => {
  const second = new Sessions({
    ...settings,
    url: new URL("https://home.den.example.com"),
  });
  const token = tokenOf(sessions.create());
  const cookies = `snakeden_session=made-up; ${token}; snakeden_session=1.x`;
  expect(second.read(withCookie(cookies))).toBeDefined();
});

test("the cookie goes back to the den's own host and to no other", () => {
  const attributes = (setCookie: string) =>
    setCookie.toLowerCase().split("; ").slice(1);
  // At the top of a domain, a cookie for the whole domain would reach every app on it.
  for (const url of ["https://example.com", "https://den.example.com"]) {
    const dens = new Sessions({ ...settings, url: new URL(url) });
    for (const cookie of [dens.create(), dens.clear()]) {
      expect(attributes(cookie).join()).not.toContain("domain");
      expect(attributes(cookie)).toContain("httponly");
      expect(attributes(cookie)).toContain("samesite=lax");
      expect(attributes(cookie)).toContain("secure");
    }
  }
  const local = new URL("http://localhost:4400");
  const cookie = new Sessions({ ...settings, url: local }).create();
  expect(attributes(cookie)).not.toContain("secure");
});
