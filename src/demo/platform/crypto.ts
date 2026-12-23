/** `node:crypto` for the demo. Nothing here protects anything, because the den and its secrets are in the page. */
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Buffer } from "./buffer.ts";

type Data = string | Uint8Array;
const bytesOf = (data: Data) => new Uint8Array(Buffer.from(data as string));

function digester(hash: {
  update(bytes: Uint8Array): unknown;
  digest(): Uint8Array;
}) {
  const self = {
    update(data: Data) {
      hash.update(bytesOf(data));
      return self;
    },
    digest(encoding?: "hex" | "base64url") {
      const bytes = Buffer.from(hash.digest());
      return encoding ? bytes.toString(encoding) : bytes;
    },
  };
  return self;
}

export const createHash = (_: "sha256") => digester(sha256.create());
export const createHmac = (_: "sha256", key: Data) =>
  digester(hmac.create(sha256, bytesOf(key)));

export const randomBytes = (length: number) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(length)));
export const randomUUID = () => crypto.randomUUID();
export const randomInt = (end: number) => Math.floor(Math.random() * end);

export const timingSafeEqual = (one: Uint8Array, other: Uint8Array) =>
  Buffer.compare(one, other) === 0;

/** A pretend curve. The keys look right, and only have to fit together. */
export function createECDH(_: "prime256v1") {
  let secret: Buffer = randomBytes(32);
  const publicKey = () =>
    Buffer.concat([
      Buffer.from([4]),
      ...["x", "y"].map((part) =>
        Buffer.from(sha256(bytesOf(Buffer.concat([secret, bytesOf(part)])))),
      ),
    ]);
  return {
    setPrivateKey(key: string, encoding: "base64url") {
      secret = Buffer.from(key, encoding);
    },
    getPublicKey: (encoding: "base64url") => publicKey().toString(encoding),
    getPrivateKey: (encoding: "base64url") => secret.toString(encoding),
    generateKeys(encoding: "base64url") {
      secret = randomBytes(32);
      return publicKey().toString(encoding);
    },
  };
}

/** For what the demo never does: it has no passkeys and no second den. */
const never = (): never => {
  throw new Error("The demo can't do this.");
};
export const createPublicKey = never;
export const generateKeyPairSync = never;
export const verify = never;
