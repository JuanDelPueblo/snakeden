import {
  createHash,
  createPublicKey,
  type KeyObject,
  verify,
} from "node:crypto";
import { type Cbor, readCbor } from "./cbor.ts";

// The part of https://www.w3.org/TR/webauthn-3/ that a den needs: passkeys that check who holds them, and
// no proof of who has made the device.

/** What both sides of a ceremony have to agree on. */
export type Expected = {
  /** The address of the den, as the browser says it. */
  origin: string;
  /** The host that the passkeys belong to. They also work for the names below it. */
  rpId: string;
  /** Whether this den has given out the challenge, for this purpose and not long ago. */
  isOwnChallenge: (challenge: string) => boolean;
};

/** The public half of a passkey. Nothing in it is secret. */
export type PublicKey =
  | { kty: "EC"; crv: "P-256"; x: string; y: string }
  | { kty: "OKP"; crv: "Ed25519"; x: string }
  | { kty: "RSA"; n: string; e: string };

/** In the order of preference. The numbers come from the list of COSE algorithms. */
const numbers = {
  ES256: -7,
  /** With Ed25519 */
  EdDSA: -8,
  /** Windows Hello needs it. */
  RS256: -257,
};
export const algorithms = Object.values(numbers);

const flags = {
  ...{ present: 0x01, verified: 0x04 },
  /** Other devices may get it, and it is there already. */
  ...{ canBeCopied: 0x08, isCopied: 0x10 },
  ...{ hasPasskey: 0x40, hasMore: 0x80 },
};
const longestId = 1023;

/** Says what isn't right, for the log and for tests. People get a sentence without details. */
export class WebAuthnError extends Error {
  override name = "WebAuthnError";
}

function must(condition: unknown, text: string): asserts condition {
  if (!condition) throw new WebAuthnError(text);
}

/** Reads the answer of a browser that has made a passkey. */
export function readNewPasskey(
  answer: { clientData: Uint8Array; attestation: Uint8Array },
  expected: Expected,
): { id: string; publicKey: PublicKey; counter: number } {
  readClientData(answer.clientData, "webauthn.create", expected);
  const { value: attestation, end } = read(answer.attestation);
  must(
    end === answer.attestation.length,
    "The answer is longer than it should be.",
  );
  must(attestation instanceof Map, "The attestation isn't a map.");
  const authenticatorData = attestation.get("authData");
  must(
    authenticatorData instanceof Uint8Array,
    "The attestation has no data of the authenticator.",
  );
  const data = readAuthenticatorData(authenticatorData, expected);
  must(data.passkey, "The answer has no passkey.");
  const { id, key } = data.passkey;
  const publicKey = readKey(key);
  // Node looks at the numbers in it too.
  importKey(publicKey);
  return { id, publicKey, counter: data.counter };
}

/** Checks that the holder of a passkey has answered now. Returns the new counter. */
export function checkLogin(
  answer: {
    clientData: Uint8Array;
    authenticatorData: Uint8Array;
    signature: Uint8Array;
  },
  known: { publicKey: PublicKey; counter: number },
  expected: Expected,
): { counter: number } {
  const { clientData, authenticatorData, signature } = answer;
  readClientData(clientData, "webauthn.get", expected);
  const { counter } = readAuthenticatorData(authenticatorData, expected);
  const signed = Buffer.concat([authenticatorData, sha256(clientData)]);
  const { publicKey } = known;
  const isRight = verify(
    // Ed25519 brings its own hash.
    publicKey.kty === "OKP" ? null : "sha256",
    signed,
    importKey(publicKey),
    signature,
  );
  must(isRight, "The signature is wrong.");
  // Passkeys that several devices share always say zero.
  const isCounting = counter > 0 || known.counter > 0;
  must(
    !isCounting || counter > known.counter,
    "The counter went back, so there may be a copy of this passkey.",
  );
  return { counter };
}

function readClientData(
  bytes: Uint8Array,
  type: "webauthn.create" | "webauthn.get",
  { origin, isOwnChallenge }: Expected,
): void {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new WebAuthnError("The data of the browser can't be read.");
  }
  must(data?.type === type, "The answer is for something else.");
  must(data.origin === origin, "The answer comes from another address.");
  must(data.crossOrigin !== true, "The answer comes from inside another page.");
  must(
    typeof data.challenge === "string" && isOwnChallenge(data.challenge),
    "The challenge is unknown, too old or used already.",
  );
}

function readAuthenticatorData(bytes: Uint8Array, { rpId }: Expected) {
  must(bytes.length >= 37, "The data of the authenticator is too short.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  must(
    sha256(new TextEncoder().encode(rpId)).equals(bytes.subarray(0, 32)),
    "The passkey belongs to another host.",
  );
  const flag = view.getUint8(32);
  must(flag & flags.present, "Nobody was there.");
  must(flag & flags.verified, "The device didn't check who holds it.");
  must(
    flag & flags.canBeCopied || !(flag & flags.isCopied),
    "The device says that it has copied what can't be copied.",
  );
  const counter = view.getUint32(33);
  const passkey =
    flag & flags.hasPasskey ? readPasskey(bytes, view) : undefined;
  let end = passkey?.end ?? 37;
  // What browsers and devices add, such as how well the passkey is protected.
  if (flag & flags.hasMore) end += read(bytes.subarray(end)).end;
  must(end === bytes.length, "The data is longer than it should be.");
  return { counter, passkey };
}

function readPasskey(bytes: Uint8Array, view: DataView) {
  // 16 bytes name the kind of the device, which nothing here needs.
  must(bytes.length >= 55, "The passkey is cut off.");
  const length = view.getUint16(53);
  const start = 55 + length;
  must(
    length > 0 && length <= longestId && bytes.length > start,
    "The id of the passkey has a wrong length.",
  );
  const key = read(bytes.subarray(start));
  return {
    id: Buffer.from(bytes.subarray(55, start)).toString("base64url"),
    key: key.value,
    end: start + key.end,
  };
}

/** Takes only the kinds of keys that `algorithms` names, each with its own numbers. */
function readKey(key: Cbor): PublicKey {
  must(key instanceof Map, "The key isn't a map.");
  const text = (name: number, lengths: (length: number) => boolean) => {
    const value = key.get(name);
    must(
      value instanceof Uint8Array && lengths(value.length),
      "A part of the key is missing or has a wrong length.",
    );
    return Buffer.from(value).toString("base64url");
  };
  const is = (length: number) => (one: number) => one === length;
  const kind = `${key.get(1)} ${key.get(3)}`;
  switch (kind) {
    case "2 -7":
      must(key.get(-1) === 1, "The key is on another curve.");
      return {
        kty: "EC",
        crv: "P-256",
        x: text(-2, is(32)),
        y: text(-3, is(32)),
      };
    case "1 -8":
      must(key.get(-1) === 6, "The key is on another curve.");
      return { kty: "OKP", crv: "Ed25519", x: text(-2, is(32)) };
    case "3 -257": {
      // At most 4096 bits.
      const n = text(-1, (length) => length <= 512);
      const e = text(-2, (length) => length >= 1 && length <= 4);
      // With other numbers, anyone could sign, or find out the private half of the key.
      const [modulus, exponent] = [toNumber(n), toNumber(e)];
      must(
        modulus >> 2047n > 0n && modulus & 1n && exponent > 2n && exponent & 1n,
        "The key is too weak.",
      );
      return { kty: "RSA", n, e };
    }
    default:
      throw new WebAuthnError("The key is of another kind.");
  }
}

const toNumber = (text: string) =>
  BigInt(`0x0${Buffer.from(text, "base64url").toString("hex")}`);

function importKey(key: PublicKey): KeyObject {
  try {
    return createPublicKey({ key, format: "jwk" });
  } catch (error) {
    throw new WebAuthnError("The key isn't right.", { cause: error });
  }
}

function read(bytes: Uint8Array): ReturnType<typeof readCbor> {
  try {
    return readCbor(bytes);
  } catch (error) {
    throw new WebAuthnError("The answer can't be read.", { cause: error });
  }
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest();
