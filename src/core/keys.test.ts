import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { migrate } from "./database.ts";
import { newKey } from "./key-text.ts";
import { isOpenTo, keyIn, Keys } from "./keys.ts";
import { loginSecret } from "./login-secret.ts";

const minute = 60_000;
const settings = { password: "a long password", sessionKey: "k".repeat(32) };

function setUp() {
  const database = new Database(":memory:", { strict: true });
  migrate(database);
  let now = Date.parse("2026-12-23T08:00:00Z");
  const open = (password = settings.password) =>
    new Keys(
      database,
      () => loginSecret({ ...settings, password }),
      () => now,
    );
  return { database, open, keys: open(), pass: (ms: number) => (now += ms) };
}
const withKey = (key: string) =>
  new Request("https://den.example.com/api/events", {
    headers: { authorization: `Bearer ${key}` },
  });
function ask(keys: Keys, name = "Ed's laptop", client = "192.0.2.1") {
  const key = newKey();
  const { code } = keys.ask({ name, key }, client);
  return { key, code, request: withKey(key) };
}

test("a key opens nothing before somebody has allowed it, and nothing after it was removed", () => {
  const { keys, database } = setUp();
  const { key, code, request } = ask(keys);
  expect(keys.read(request)).toBeUndefined();
  expect(keys.answer(request)).toEqual({ state: "waiting" });
  expect(keys.answer(withKey(newKey()))).toEqual({ state: "unknown" });
  expect(keys.find(code.toLowerCase().replace("-", " ")).name).toBe(
    "Ed's laptop",
  );

  const { id } = keys.allow(code, "look");
  expect(keys.read(request)).toMatchObject({ id, rights: "look" });
  expect(keys.answer(request)).toMatchObject({ state: "ready" });
  // The code has done its work.
  expect(() => keys.allow(code, "change")).toThrow("No computer waits");
  expect(JSON.stringify(database.query("SELECT * FROM command_keys").all()))
    // Whoever reads the database can't use it.
    .not.toContain(key);

  const end = keys.endOf(id);
  keys.remove(id);
  expect(end.aborted).toBe(true);
  expect(keys.read(request)).toBeUndefined();
  expect(keys.list()).toEqual([]);
});

test("a code ends after ten minutes, and so does the wait of its computer", () => {
  const { keys, pass } = setUp();
  const { code, request } = ask(keys);
  pass(10 * minute - 1);
  keys.find(code);
  pass(1);
  expect(() => keys.find(code)).toThrow("No computer waits");
  expect(keys.answer(request)).toEqual({ state: "unknown" });
});

test("a computer that was refused hears it, and its code is over", () => {
  const { keys } = setUp();
  const { code, request } = ask(keys);
  keys.refuse(code);
  expect(keys.answer(request)).toEqual({ state: "refused" });
  expect(() => keys.allow(code, "look")).toThrow("No computer waits");
});

test("codes can't be guessed", () => {
  const { keys, pass } = setUp();
  const { code } = ask(keys);
  for (let i = 0; i < 5; i++) {
    expect(() => keys.find("BBBB-BBBB")).toThrow("No computer waits");
  }
  expect(() => keys.find(code)).toThrow("Too many wrong codes");
  pass(minute);
  expect(keys.find(code).code).toBe(code);
});

test("a stranger can't push out the computer of somebody else", () => {
  const { keys } = setUp();
  const { code } = ask(keys);
  const own = Array.from({ length: 6 }, () => ask(keys, "x", "203.0.113.1"));
  // Each one only drives out its own.
  expect(() => keys.find(own[0]!.code)).toThrow("No computer waits");
  keys.find(own[5]!.code);
  expect(() => {
    for (let i = 0; i < 300; i++) ask(keys, "x", `client ${i}`);
  }).toThrow("Too many computers wait");
  expect(keys.find(code).name).toBe("Ed's laptop");
});

test("the name of a computer has nothing in it that nobody sees", () => {
  const { keys } = setUp();
  const { code } = ask(keys, `  Ed's\u202e \n laptop\u0007${"x".repeat(100)}`);
  const { name } = keys.find(code);
  expect(name).toStartWith("Ed's laptopxx");
  expect(name).toHaveLength(40);
  const key = newKey();
  const blank = ["", "\u200b", "\u3164", "\u2800", "\ufe0f\ufe0f", " \u034f"];
  for (const wrong of [...blank, 7, undefined]) {
    expect(() => keys.ask({ name: wrong, key }, "x")).toThrow("needs a name");
  }
  expect(keys.find(ask(keys, "lap\u034f\u3164top").code).name).toBe("laptop");
  expect(() => keys.ask({ name: "x", key: undefined }, "x")).toThrow("no key");
});

test("a new password ends every key", () => {
  const { keys, open } = setUp();
  const { code, request } = ask(keys);
  keys.allow(code, "change");
  const later = open("another password");
  expect(later.read(request)).toBeUndefined();
  expect(later.list()).toEqual([]);
  expect(open().read(request)).toBeDefined();
});

test("the last use is remembered, but not written each time", () => {
  const { keys, pass } = setUp();
  const { code, request } = ask(keys);
  expect(keys.allow(code, "look").usedAt).toBeUndefined();
  keys.read(request);
  const [{ usedAt } = {}] = keys.list();
  expect(usedAt).toBe("2026-12-23T08:00:00.000Z");
  pass(minute / 2);
  keys.read(request);
  expect(keys.list()[0]!.usedAt).toBe(usedAt!);
  pass(minute);
  keys.read(request);
  expect(keys.list()[0]!.usedAt).toBe("2026-12-23T08:01:30.000Z");
});

test("a key that can only look changes nothing", () => {
  const paths = ["/api/apps/action", "/api/config/check", "/api/vms/action"];
  for (const path of paths) {
    expect(isOpenTo("look", "POST", path)).toBe(false);
    expect(isOpenTo("change", "POST", path)).toBe(true);
  }
  for (const rights of ["look", "change"] as const) {
    expect(isOpenTo(rights, "GET", "/api/events")).toBe(true);
    for (const path of [
      ...["/api/keys", "/api/keys/allow", "/api/keys/remove", "/api/login"],
      ...["/api/notifications/devices", "/api/machines/invite"],
      ...["/api/apps/settings", "/api/backups/targets", "/api/profile"],
    ]) {
      expect(isOpenTo(rights, "GET", path)).toBe(false);
      expect(isOpenTo(rights, "POST", path)).toBe(false);
    }
    expect(isOpenTo(rights, "DELETE", "/api/events")).toBe(false);
  }
});

test("only what looks like a key counts as one", () => {
  const read = (authorization: string) =>
    keyIn(new Request("https://x.example.com", { headers: { authorization } }));
  const key = newKey();
  expect(read(`Bearer ${key}`)).toBe(key);
  // It can be for a proxy in front of the den.
  for (const other of ["Basic YTpi", "Bearer abc", `Bearer ${key}x`, key]) {
    expect(read(other)).toBeUndefined();
  }
});
