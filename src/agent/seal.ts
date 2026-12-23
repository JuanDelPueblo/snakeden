import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { protocolVersion, type Release } from "./protocol.ts";

/** Keys travel and rest as the 32 raw bytes in base64url. */
export type KeyPair = { publicKey: string; privateKey: string };

export function newKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ format: "jwk" }).x!,
    privateKey: privateKey.export({ format: "jwk" }).d!,
  };
}

/** Whether the two halves belong together. A damaged file has others. */
export function isKeyPair({ publicKey, privateKey }: KeyPair): boolean {
  try {
    const signature = signText(privateKey, publicKey, "pair");
    return verifyText(publicKey, "pair", signature);
  } catch {
    return false;
  }
}

export const newNonce = () => randomBytes(32).toString("base64url");
export const hashOf = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function privateKeyFrom(d: string, x: string): KeyObject {
  return createPrivateKey({
    key: { kty: "OKP", crv: "Ed25519", d, x },
    format: "jwk",
  });
}

export function signText(
  privateKey: string,
  publicKey: string,
  text: string,
): string {
  return sign(
    null,
    Buffer.from(text),
    privateKeyFrom(privateKey, publicKey),
  ).toString("base64url");
}

export function verifyText(
  publicKey: string,
  text: string,
  signature: string,
): boolean {
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: publicKey },
      format: "jwk",
    });
    return verify(
      null,
      Buffer.from(text),
      key,
      Buffer.from(signature, "base64url"),
    );
  } catch {
    // Not every 32 bytes are a key.
    return false;
  }
}

/**
 * What both sides sign in the greeting. It names everything that must not be swapped: a signature
 * of another connection, another den or another kind of greeting never fits.
 */
export function transcript(
  parts: {
    kind: "join" | "connect";
    denNonce: string;
    agentNonce: string;
    agentKey: string;
    /** The agent knows it from the pasted command, or from joining. */
    denKey: string;
    /** The machine, or in "join" the hash of the one-time key. */
    subject: string;
    /** The `run` of "connect", or empty in "join". */
    run: string;
    /** What both speak, when it's an older one than usual. */
    protocol?: number;
  },
  signer: "agent" | "den",
): string {
  return [
    `snakeden machine ${parts.protocol ?? protocolVersion}`,
    signer,
    parts.kind,
    parts.denNonce,
    parts.agentNonce,
    parts.agentKey,
    parts.denKey,
    parts.subject,
    parts.run,
  ].join("\n");
}

/** What the release key signs. */
export const releaseText = ({ version, architecture, sha256 }: Release) =>
  `snakeden release\n${version}\n${architecture}\n${sha256}`;

/** What the den signs: the transcript, and what it tells in its answer. */
export function welcomeText(
  parts: Parameters<typeof transcript>[0],
  { machineId, url }: { machineId: string; url: string },
): string {
  return `${transcript(parts, "den")}\n${machineId}\n${url}`;
}

type Side = "agent" | "den";

/**
 * Signs and checks every message after the greeting, so that whoever ends the TLS connection on the
 * way can't add, change, repeat or reorder one. A missing last message can't be noticed here.
 */
export class Seal {
  private sent = 0;
  /** How many messages of the other side were opened. */
  received = 0;
  private readonly session: string;
  private readonly signKey: KeyObject;
  private readonly otherKey: string;
  private readonly side: Side;

  constructor(options: {
    side: Side;
    own: KeyPair;
    /** The public key of the other side. */
    other: string;
    /** The `welcomeText` of this connection. */
    welcome: string;
  }) {
    this.side = options.side;
    this.signKey = privateKeyFrom(
      options.own.privateKey,
      options.own.publicKey,
    );
    this.otherKey = options.other;
    this.session = hashOf(options.welcome);
  }

  close(message: unknown): string {
    const body = JSON.stringify(message);
    const count = ++this.sent;
    const signature = sign(
      null,
      Buffer.from(this.signed(this.side, count, body)),
      this.signKey,
    ).toString("base64url");
    return JSON.stringify([count, body, signature]);
  }

  /** Throws when the message isn't the next one of the other side. */
  open(sealed: string): unknown {
    const parts: unknown = JSON.parse(sealed);
    if (!Array.isArray(parts) || parts.length !== 3) {
      throw new Error("The message isn't sealed.");
    }
    const [count, body, signature] = parts as [unknown, unknown, unknown];
    const other = this.side === "den" ? "agent" : "den";
    if (
      count !== this.received + 1 ||
      typeof body !== "string" ||
      typeof signature !== "string" ||
      !verifyText(this.otherKey, this.signed(other, count, body), signature)
    ) {
      throw new Error("The seal of the message is broken.");
    }
    this.received = count;
    return JSON.parse(body);
  }

  private signed(side: Side, count: number, body: string): string {
    return `${this.session}\n${side}\n${count}\n${body}`;
  }
}
