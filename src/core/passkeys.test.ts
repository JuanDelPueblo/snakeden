import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { migrate } from "./database.ts";
import { challengeMs, Passkeys } from "./passkeys.ts";
import { TestAuthenticator } from "./test-authenticator.ts";

const url = new URL("https://den.example.com/");

function setUp() {
  // What the den writes to its log about a refusal.
  spyOn(console, "error").mockImplementation(() => {});
  const database = new Database(":memory:", { strict: true });
  migrate(database);
  let now = Date.parse("2026-12-23T08:00:00Z");
  const open = (options = {}) =>
    new Passkeys(database, { url, ...options }, () => now);
  return {
    database,
    open,
    passkeys: open(),
    pass: (ms: number) => (now += ms),
  };
}

function add(passkeys: Passkeys, name = "Chrome on Android") {
  const device = new TestAuthenticator();
  const { challenge } = passkeys.beginAdd(name);
  return { device, passkey: passkeys.add(name, device.make(challenge)) };
}
const challengeOf = (passkeys: Passkeys) => passkeys.beginLogin()!.challenge;

test("a passkey logs in until it is removed", () => {
  const { passkeys, pass } = setUp();
  expect(passkeys.beginLogin()).toBeUndefined();
  const { device, passkey } = add(passkeys, "  Ed's\n phone ");
  expect(passkey).toEqual({
    id: device.id.toString("base64url"),
    name: "Ed's phone",
    addedAt: "2026-12-23T08:00:00.000Z",
  });
  expect(passkeys.beginAdd("Phone").known).toEqual([passkey.id]);

  pass(60_000);
  passkeys.logIn(device.use(challengeOf(passkeys)));
  expect(passkeys.list()[0]!.usedAt).toBe("2026-12-23T08:01:00.000Z");
  passkeys.rename(passkey.id, "Phone");
  expect(passkeys.list()[0]!.name).toBe("Phone");
  expect(() => passkeys.rename(passkey.id, " \u200b ")).toThrow("a name");

  const answer = device.use(challengeOf(passkeys));
  passkeys.remove(passkey.id);
  expect(() => passkeys.logIn(answer)).toThrow("doesn't have this passkey");
  expect(() => passkeys.rename(passkey.id, "Phone")).toThrow("anymore");
  expect(passkeys.list()).toEqual([]);
});

test("every challenge works once, for a while, for its purpose and in one den", () => {
  const { passkeys, open, pass } = setUp();
  const { device } = add(passkeys);
  const refused = (challenge: string) =>
    expect(() => passkeys.logIn(device.use(challenge))).toThrow("didn't work");

  const challenge = challengeOf(passkeys);
  passkeys.logIn(device.use(challenge));
  refused(challenge);
  // The same bytes in another spelling.
  refused(`${challenge}=`);

  // A stranger who guesses doesn't use up the challenge of somebody else.
  const waiting = challengeOf(passkeys);
  const answer = device.use(waiting);
  expect(() =>
    passkeys.logIn({ ...answer, signature: Buffer.alloc(70) }),
  ).toThrow("didn't work");
  passkeys.logIn(answer);

  const late = challengeOf(passkeys);
  pass(challengeMs - 1);
  passkeys.logIn(device.use(late));
  const tooLate = challengeOf(passkeys);
  pass(challengeMs);
  refused(tooLate);

  refused(passkeys.beginAdd("Phone").challenge);
  refused(challengeOf(open()));
  refused("");
  refused("A".repeat(75));
  const other = new TestAuthenticator();
  expect(() =>
    passkeys.add("Other", other.make(challengeOf(passkeys))),
  ).toThrow("couldn't be added");
});

test("a used challenge stays used, also after the clock was corrected", () => {
  const { passkeys, pass } = setUp();
  const { device } = add(passkeys);
  const answer = device.use(challengeOf(passkeys));
  pass(-60 * 60_000);
  passkeys.logIn(answer);
  // By now it would be forgotten, if its end were counted from its use.
  pass(16 * 60_000);
  passkeys.logIn(device.use(challengeOf(passkeys)));
  expect(() => passkeys.logIn(answer)).toThrow("didn't work");
});

test("a name that nobody can read is refused before the device makes anything", () => {
  const { passkeys } = setUp();
  for (const name of ["   ", "\u200b\u2060"]) {
    expect(() => passkeys.beginAdd(name)).toThrow("Give the passkey a name");
  }
  expect(() => passkeys.beginAdd("a".repeat(41))).toThrow("too long");
});

test("after a move to another address, the passkeys of the old one open nothing", () => {
  const { passkeys, open } = setUp();
  const { device, passkey } = add(passkeys, "Phone");
  const moved = open({ url: new URL("https://snakeden.example.org") });
  expect(moved.beginLogin()).toBeUndefined();
  expect(moved.has(passkey.id)).toBeFalse();
  expect(moved.export()).toEqual([]);
  expect(moved.beginAdd("Phone").known).toEqual([]);
  expect(moved.list()).toMatchObject([{ otherHost: "den.example.com" }]);
  expect(() => moved.logIn(device.use(challengeOf(passkeys)))).toThrow(
    "doesn't have this passkey",
  );
  // It works again at the old one, unless somebody removes it.
  passkeys.logIn(device.use(challengeOf(passkeys)));
  moved.remove(passkey.id);
  expect(passkeys.list()).toEqual([]);
});

test("a counter is kept, so an older copy of the passkey is refused", () => {
  const { passkeys } = setUp();
  const { device } = add(passkeys);
  const logIn = (counter: number) => {
    device.counter = counter;
    passkeys.logIn(device.use(challengeOf(passkeys)));
  };
  logIn(3);
  logIn(4);
  expect(() => logIn(4)).toThrow("didn't work");
  logIn(5);
});

test("nobody adds a passkey twice, or in place of another", () => {
  const { passkeys } = setUp();
  const { device } = add(passkeys);
  const { challenge } = passkeys.beginAdd("Phone");
  expect(() => passkeys.add("Again", device.make(challenge))).toThrow(
    "already",
  );
  expect(passkeys.list()).toHaveLength(1);
});

test("a login works although the den can't save when it was", () => {
  const { passkeys, database } = setUp();
  const { device } = add(passkeys);
  database.run("PRAGMA query_only = ON");
  passkeys.logIn(device.use(challengeOf(passkeys)));
});

test("a den below the host of the passkeys can open with the same ones", () => {
  const { passkeys, open } = setUp();
  const { device } = add(passkeys);
  const home = open({
    url: new URL("https://home.den.example.com"),
    rpId: "den.example.com",
  });
  expect(home.beginLogin()!.rpId).toBe("den.example.com");
  // The browser says the address of the page that is open.
  const answer = device.use(challengeOf(home), {
    origin: "https://home.den.example.com",
  });
  home.logIn(answer);
  expect(() => home.logIn(device.use(challengeOf(home)))).toThrow(
    "didn't work",
  );
});

test("the home den gets the passkeys without anything that opens the den", () => {
  const { passkeys } = setUp();
  const { device, passkey } = add(passkeys, "Phone");
  const shared = passkeys.export();
  expect(Object.keys(shared[0]!).sort()).toEqual([
    ...["addedAt", "id", "name", "publicKey"],
  ]);
  const other = new Passkeys(setUp().database, {
    url: new URL("https://home.den.example.com"),
    rpId: "den.example.com",
  });
  other.replace(shared);
  const origin = "https://home.den.example.com";
  device.counter = 7;
  const logIn = () => other.logIn(device.use(challengeOf(other), { origin }));
  logIn();
  // What the main den says again changes nothing here.
  passkeys.rename(passkey.id, "Old phone");
  other.replace(passkeys.export());
  expect(other.list()[0]).toMatchObject({ name: "Old phone" });
  expect(other.list()[0]!.usedAt).toBeString();
  expect(logIn).toThrow("didn't work");
  other.replace([]);
  expect(other.beginLogin()).toBeUndefined();
});
