import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";

type Kind = "ES256" | "EdDSA" | "RS256";
/** What a test makes wrong. */
type Wrong = {
  type?: string;
  origin?: string;
  rpId?: string;
  crossOrigin?: boolean;
  flags?: number;
  /** What a device adds behind everything else. */
  more?: Uint8Array;
};

const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest();

/** Stands for a phone with one passkey, together with its browser. */
export class TestAuthenticator {
  readonly id = randomBytes(20);
  counter = 0;
  /** What the den keeps, in the form of COSE. */
  key: Buffer;
  private readonly privateKey: KeyObject;

  constructor(
    private readonly kind: Kind = "ES256",
    private readonly place = {
      origin: "https://den.example.com",
      rpId: "den.example.com",
    },
  ) {
    const { publicKey, privateKey } =
      kind === "ES256"
        ? generateKeyPairSync("ec", { namedCurve: "P-256" })
        : kind === "EdDSA"
          ? generateKeyPairSync("ed25519")
          : generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKey = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    const part = (name: "x" | "y" | "n" | "e") =>
      Buffer.from(jwk[name] as string, "base64url");
    this.key = cbor(
      new Map<number, number | Buffer>(
        kind === "ES256"
          ? [
              [1, 2],
              [3, -7],
              [-1, 1],
              [-2, part("x")],
              [-3, part("y")],
            ]
          : kind === "EdDSA"
            ? [
                [1, 1],
                [3, -8],
                [-1, 6],
                [-2, part("x")],
              ]
            : [
                [1, 3],
                [3, -257],
                [-1, part("n")],
                [-2, part("e")],
              ],
      ),
    );
  }

  /** Makes the passkey. */
  make(challenge: string, wrong: Wrong = {}) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(this.id.length);
    const { more = Buffer.alloc(0), ...rest } = wrong;
    const authData = Buffer.concat([
      this.authenticatorData({ flags: 0x45, ...rest }),
      ...[Buffer.alloc(16), length, this.id, this.key, more],
    ]);
    return {
      clientData: this.clientData(challenge, "webauthn.create", wrong),
      attestation: cbor(
        new Map<string, Cbor>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ]),
      ),
    };
  }

  /** Answers a login. */
  use(challenge: string, wrong: Wrong = {}) {
    const clientData = this.clientData(challenge, "webauthn.get", wrong);
    const authenticatorData = this.authenticatorData({ flags: 0x05, ...wrong });
    const signed = Buffer.concat([authenticatorData, sha256(clientData)]);
    const hash = this.kind === "EdDSA" ? null : "sha256";
    return {
      id: this.id.toString("base64url"),
      ...{ clientData, authenticatorData },
      signature: sign(hash, signed, this.privateKey),
    };
  }

  private clientData(challenge: string, type: string, wrong: Wrong): Buffer {
    const { origin } = this.place;
    const { rpId: _, flags: __, more: ___, ...rest } = wrong;
    return Buffer.from(
      JSON.stringify({ type, challenge, origin, crossOrigin: false, ...rest }),
    );
  }

  private authenticatorData({
    rpId,
    flags = 0,
    more = Buffer.alloc(0),
  }: Wrong): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    const host = sha256(rpId ?? this.place.rpId);
    return Buffer.concat([host, Buffer.from([flags]), counter, more]);
  }
}

type Cbor = number | string | Uint8Array | Map<string | number, Cbor>;

/** Writes the few kinds of values that a passkey needs. */
export function cbor(value: Cbor): Buffer {
  const head = (kind: number, size: number) => {
    if (size < 24) return Buffer.from([(kind << 5) | size]);
    if (size < 256) return Buffer.from([(kind << 5) | 24, size]);
    return Buffer.from([(kind << 5) | 25, size >> 8, size & 255]);
  };
  if (typeof value === "number") {
    return value < 0 ? head(1, -1 - value) : head(0, value);
  }
  if (typeof value === "string") {
    return Buffer.concat([
      head(3, Buffer.byteLength(value)),
      Buffer.from(value),
    ]);
  }
  if (value instanceof Uint8Array) {
    return Buffer.concat([head(2, value.length), value]);
  }
  return Buffer.concat([
    head(5, value.size),
    ...[...value].flatMap(([key, one]) => [cbor(key), cbor(one)]),
  ]);
}
