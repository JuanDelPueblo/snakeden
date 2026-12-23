import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeSafely } from "./store.ts";
import { AgentProblem } from "./system.ts";

/** What precedes the 32 bytes of a private X25519 key in PKCS #8. */
const pkcs8Start = Buffer.from("302e020100300506032b656e04220420", "hex");
const privateName = "age-secret-key-";

/** The key that opens the secrets of this machine in the config repo, in the form that `age-keygen` writes. */
export type AgeKey = { publicKey: string; privateKey: string };

export const keyFileIn = (folder: string) => join(folder, "age.key");

export function newAgeKey(): AgeKey {
  const { privateKey } = generateKeyPairSync("x25519");
  const bytes = Buffer.from(
    privateKey.export({ format: "jwk" }).d!,
    "base64url",
  );
  return ageKeyOf(encode(privateName, bytes).toUpperCase())!;
}

/** Finds the key in what somebody pasted, which can be the whole file. Undefined when there is none. */
export function ageKeyOf(text: string): AgeKey | undefined {
  const [found] = /AGE-SECRET-KEY-1[0-9A-Z]+/.exec(text.toUpperCase()) ?? [];
  const bytes = found && decode(privateName, found.toLowerCase());
  if (!bytes || bytes.length !== 32) return undefined;
  const privateKey = createPrivateKey({
    key: Buffer.concat([pkcs8Start, bytes]),
    format: "der",
    type: "pkcs8",
  });
  const { x } = createPublicKey(privateKey).export({ format: "jwk" });
  return {
    publicKey: encode("age", Buffer.from(x!, "base64url")),
    privateKey: found,
  };
}

/** Undefined when this machine has none yet. */
export function readAgeKey(folder: string): AgeKey | undefined {
  const path = keyFileIn(folder);
  if (!existsSync(path)) return undefined;
  const key = ageKeyOf(readFileSync(path, "utf8"));
  // With a new one, the machine couldn't open any secret, and the old one would be gone.
  if (!key) throw new AgentProblem(`The key in ${path} is damaged.`);
  return key;
}

export function saveAgeKey(folder: string, key: AgeKey): void {
  const { publicKey, privateKey } = key;
  writeSafely(
    keyFileIn(folder),
    `# created: ${new Date().toISOString()}\n# public key: ${publicKey}\n${privateKey}\n`,
  );
}

// Bech32, as in BIP 173. It holds five bits in each character, and six more characters to find mistakes.

const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function encode(name: string, bytes: Uint8Array): string {
  const data = regroup(bytes, 8, 5, true)!;
  const sum = checksum([...spread(name), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = Array.from(
    { length: 6 },
    (_, i) => (sum >> (5 * (5 - i))) & 31,
  );
  return `${name}1${[...data, ...check].map((one) => alphabet[one]).join("")}`;
}

function decode(name: string, text: string): Buffer | undefined {
  const data = [...text.slice(name.length + 1)].map((one) =>
    alphabet.indexOf(one),
  );
  if (!text.startsWith(`${name}1`) || data.includes(-1)) return undefined;
  if (checksum([...spread(name), ...data]) !== 1) return undefined;
  const bytes = regroup(data.slice(0, -6), 5, 8, false);
  return bytes && Buffer.from(bytes);
}

const spread = (name: string) => [
  ...[...name].map((one) => one.charCodeAt(0) >> 5),
  0,
  ...[...name].map((one) => one.charCodeAt(0) & 31),
];

function checksum(values: number[]): number {
  const generator = [
    0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3,
  ];
  let sum = 1;
  for (const value of values) {
    const top = sum >>> 25;
    sum = ((sum & 0x1ffffff) << 5) ^ value;
    for (const [i, one] of generator.entries()) {
      if ((top >> i) & 1) sum ^= one;
    }
  }
  return sum;
}

/** Undefined when something is left over that isn't filling. */
function regroup(
  values: Iterable<number>,
  from: number,
  to: number,
  fill: boolean,
): number[] | undefined {
  let held = 0;
  let bits = 0;
  const groups: number[] = [];
  for (const value of values) {
    held = (held << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      groups.push((held >> bits) & ((1 << to) - 1));
    }
    held &= (1 << bits) - 1;
  }
  const rest = (held << (to - bits)) & ((1 << to) - 1);
  if (fill) return bits > 0 ? [...groups, rest] : groups;
  return bits >= from || rest !== 0 ? undefined : groups;
}
