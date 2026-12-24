import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { CborError, readCbor } from "./cbor.ts";
import { cbor, TestAuthenticator } from "./test-authenticator.ts";
import { checkLogin, type Expected, readNewPasskey } from "./webauthn.ts";
// The test vectors of the standard, from https://www.w3.org/TR/webauthn-3/#sctn-test-vectors
import examples from "./webauthn-examples.json";

const expected = (challenge: string, change: Partial<Expected> = {}) => ({
  ...{ origin: "https://den.example.com", rpId: "den.example.com" },
  isOwnChallenge: (given: string) => given === challenge,
  ...change,
});
const theirs = (challenge: string) =>
  expected(challenge, { origin: "https://example.org", rpId: "example.org" });
const bytes = <K extends string>(texts: Record<K, string>) =>
  Object.fromEntries(
    Object.entries<string>(texts).map(([name, text]) => [
      name,
      Buffer.from(text, "base64url"),
    ]),
  ) as Record<K, Buffer>;

/** Turns one bit, somewhere in the middle. */
function flip(given: Uint8Array, at = given.length >> 1): Buffer {
  const changed = Buffer.from(given);
  changed[at]! ^= 1;
  return changed;
}

test.each([examples.es256, examples.windows])(
  "the examples of the standard work: $title",
  ({ made, used }) => {
    const passkey = readNewPasskey(bytes(made), theirs(made.challenge));
    expect(passkey).toMatchObject({ counter: 0, publicKey: { kty: "EC" } });
    const login = bytes(used);
    const check = (change: Partial<typeof login> = {}) =>
      checkLogin({ ...login, ...change }, passkey, theirs(used.challenge));
    expect(check()).toEqual({ counter: 0 });
    expect(() => check({ signature: flip(login.signature) })).toThrow();
    expect(() =>
      check({ authenticatorData: flip(login.authenticatorData, 34) }),
    ).toThrow("signature");
  },
);

test("a certificate of the maker is no obstacle, and a key with RSA is read", () => {
  const { made } = examples.rs256;
  const { publicKey } = readNewPasskey(bytes(made), theirs(made.challenge));
  expect(publicKey).toMatchObject({ kty: "RSA", e: "AQAB" });
});

test.each([
  [examples.notVerified, "didn't check who holds it"],
  [examples.fromInsideAnotherPage, "inside another page"],
  [examples.es512, "of another kind"],
])("other examples of the standard are refused: $title", ({ made }, why) => {
  expect(() => readNewPasskey(bytes(made), theirs(made.challenge))).toThrow(
    why,
  );
});

for (const kind of ["ES256", "EdDSA", "RS256"] as const) {
  const device = new TestAuthenticator(kind);
  const passkey = readNewPasskey(device.make("one"), expected("one"));
  const check = (
    answer: Parameters<typeof checkLogin>[0],
    counter = 0,
    change: Partial<Expected> = {},
  ) =>
    checkLogin(answer, { ...passkey, counter }, expected("two", change))
      .counter;

  test(`a passkey with ${kind} logs in, and nothing in its answer can be changed`, () => {
    expect(passkey.id).toBe(device.id.toString("base64url"));
    const answer = device.use("two");
    expect(check(answer)).toBe(0);

    const { clientData, authenticatorData, signature } = answer;
    expect(() => check({ ...answer, signature: flip(signature) })).toThrow();
    expect(() => check({ ...answer, signature: Buffer.alloc(0) })).toThrow();
    // The counter is the last part of these.
    const data = flip(authenticatorData, authenticatorData.length - 1);
    expect(() => check({ ...answer, authenticatorData: data })).toThrow(
      "The signature is wrong",
    );
    const text = Buffer.from(`${clientData.toString().slice(0, -1)} }`);
    expect(() => check({ ...answer, clientData: text })).toThrow(
      "The signature is wrong",
    );
    const other = new TestAuthenticator(kind).use("two");
    expect(() => check(other)).toThrow("The signature is wrong");
  });

  test(`a login with ${kind} counts only for this place, moment and purpose`, () => {
    const refused = [
      [device.use("one"), "challenge"],
      [device.use("two", { type: "webauthn.create" }), "something else"],
      [device.use("two", { origin: "https://example.com" }), "another address"],
      [
        device.use("two", { origin: "https://den.example.com.example.net" }),
        "another address",
      ],
      [device.use("two", { rpId: "example.com" }), "another host"],
      [device.use("two", { crossOrigin: true }), "inside another page"],
      [device.use("two", { flags: 0x01 }), "didn't check who holds it"],
      [device.use("two", { flags: 0x04 }), "Nobody was there"],
      [device.use("two", { flags: 0x15 }), "copied what can't be copied"],
      [
        device.use("two", { more: Buffer.from("a0", "hex") }),
        "longer than it should be",
      ],
    ] as const;
    for (const [answer, why] of refused) {
      expect(() => check(answer)).toThrow(why);
    }
  });
}

test("a counter that doesn't rise gives a copied passkey away", () => {
  const device = new TestAuthenticator();
  const { publicKey } = readNewPasskey(device.make("one"), expected("one"));
  const check = (counter: number, known: number) => {
    device.counter = counter;
    const answer = device.use("two");
    return checkLogin(answer, { publicKey, counter: known }, expected("two"));
  };
  expect(check(6, 5)).toEqual({ counter: 6 });
  for (const counter of [5, 4, 0]) {
    expect(() => check(counter, 5)).toThrow("a copy");
  }
  expect(check(0, 0)).toEqual({ counter: 0 });
});

test("a den below the host of the passkeys can take them, at its own address", () => {
  const { id, publicKey } = readNewPasskey(
    new TestAuthenticator().make("one"),
    expected("one"),
  );
  expect(id).toBeTruthy();
  const home = "https://home.den.example.com";
  const device = new TestAuthenticator("ES256", {
    origin: home,
    rpId: "den.example.com",
  });
  const known = readNewPasskey(
    device.make("two"),
    expected("two", { origin: home }),
  );
  const answer = device.use("three");
  checkLogin(answer, known, expected("three", { origin: home }));
  expect(() => checkLogin(answer, known, expected("three"))).toThrow(
    "another address",
  );
  expect(() =>
    checkLogin(
      answer,
      { publicKey, counter: 0 },
      expected("three", { origin: home }),
    ),
  ).toThrow("signature");
});

test("a new passkey with a damaged or a strange key is refused", () => {
  const change = (key: Map<number, number | Buffer>) => {
    const device = new TestAuthenticator();
    device.key = cbor(key);
    return () => readNewPasskey(device.make("one"), expected("one"));
  };
  const point = Buffer.alloc(32, 7);
  // This point isn't on the curve.
  expect(
    change(
      new Map<number, number | Buffer>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, point],
        [-3, point],
      ]),
    ),
  ).toThrow("The key isn't right");
  expect(
    change(
      new Map<number, number | Buffer>([
        [1, 2],
        [3, -7],
        [-1, 2],
        [-2, point],
        [-3, point],
      ]),
    ),
  ).toThrow("another curve");
  expect(
    change(
      new Map<number, number | Buffer>([
        [1, 3],
        [3, -257],
        [-1, Buffer.alloc(128, 7)],
        [-2, Buffer.from([1, 0, 1])],
      ]),
    ),
  ).toThrow("too weak");
  // The key says one kind and has the numbers of another.
  expect(
    change(
      new Map<number, number | Buffer>([
        [1, 1],
        [3, -7],
        [-1, 6],
        [-2, point],
      ]),
    ),
  ).toThrow("another kind");
});

test("a key with RSA has to be as strong as it says", () => {
  const n = (bits: number) =>
    Buffer.from(
      generateKeyPairSync("rsa", { modulusLength: bits }).publicKey.export({
        format: "jwk",
      }).n!,
      "base64url",
    );
  const add = (n: Buffer, e: number[]) => () => {
    const device = new TestAuthenticator("RS256");
    device.key = cbor(
      new Map<number, number | Buffer>([
        ...([
          [1, 3],
          [3, -257],
        ] as const),
        ...([
          [-1, n],
          [-2, Buffer.from(e)],
        ] as const),
      ]),
    );
    return readNewPasskey(device.make("one"), expected("one"));
  };
  const strong = n(2048);
  add(strong, [1, 0, 1])();
  add(strong, [3])();
  const padded = Buffer.concat([Buffer.alloc(128), n(1024)]);
  const even = Buffer.from(strong);
  even[255]! &= 0xfe;
  for (const weak of [
    ...[add(padded, [1, 0, 1]), add(even, [1, 0, 1])],
    ...[add(Buffer.alloc(256), [1, 0, 1]), add(strong, [0, 0, 0, 1])],
    ...[add(strong, [1]), add(strong, [2]), add(strong, [0])],
  ]) {
    expect(weak).toThrow("too weak");
  }
});

test("nothing stands behind an answer, except what its flags name", () => {
  const add = (flags: number, more = "", change = (_: Buffer) => _) => {
    const device = new TestAuthenticator();
    const { clientData, attestation } = device.make("one", {
      ...{ flags, more: Buffer.from(more, "hex") },
    });
    return () =>
      readNewPasskey(
        { clientData, attestation: change(attestation) },
        expected("one"),
      );
  };
  // {"credProtect": 3}, which some devices add.
  const extension = "a16b6372656450726f7465637403";
  add(0xc5, extension)();
  for (const wrong of [
    ...[add(0x45, extension), add(0xc5, `${extension}00`), add(0x45, "00")],
    add(0x45, "", (bytes) => Buffer.concat([bytes, Buffer.from([0])])),
  ]) {
    expect(wrong).toThrow("longer than it should be");
  }
  expect(add(0xc5)).toThrow("can't be read");
  // Says that other devices have it, although they can't.
  expect(add(0x55)).toThrow("copied");
  add(0x5d)();
});

test("an answer that is cut off anywhere is refused", () => {
  const { clientData, attestation } = new TestAuthenticator().make("one");
  const attempt = (length: number) => () =>
    readNewPasskey(
      { clientData, attestation: attestation.subarray(0, length) },
      expected("one"),
    );
  attempt(attestation.length)();
  for (let length = 0; length < attestation.length; length++) {
    expect(attempt(length)).toThrow();
  }
  for (const text of ["", "null", "[]", "{", '"text"']) {
    expect(() =>
      readNewPasskey(
        { clientData: Buffer.from(text), attestation },
        expected("one"),
      ),
    ).toThrow();
  }
});

test("only the simple values of CBOR are read, each of them once", () => {
  const read = (hex: string) => readCbor(Buffer.from(hex, "hex")).value;
  // From the examples of RFC 8949.
  expect(read("1903e8")).toBe(1000);
  expect(read("1b000000e8d4a51000")).toBe(1000000000000);
  expect(read("3903e7")).toBe(-1000);
  expect(read("62c3bc")).toBe("ü");
  expect(read("83f5f4f6")).toEqual([true, false, null]);
  expect(read("a201020304")).toEqual(
    new Map([
      [1, 2],
      [3, 4],
    ]),
  );
  const refused = {
    "a number beyond what counts exactly": "1bffffffffffffffff",
    "a fraction": "f93c00",
    "a tag": "c11a514b67b0",
    "a list without a length": "9f0102ff",
    "the same key twice": "a201020103",
    "a long list that isn't there": "9affffffff",
    "a long text that isn't there": "7affffffff61",
    "a list in a list and so on": "81".repeat(100),
  };
  for (const hex of Object.values(refused)) expect(() => read(hex)).toThrow();
  expect(() => read("f93c00")).toThrow(CborError);
});
