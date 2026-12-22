import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import type { PushMessage } from "./shared.ts";

export type Delivery = {
  device: string;
  headers: Headers;
  message: PushMessage;
};

/**
 * A push service and the browsers behind it, for tests. It checks the signature and decrypts the
 * message by the letter of the standards (RFC 8188, 8291 and 8292), without the library that made it.
 */
export function fakePushService() {
  const browsers = new Map<
    string,
    { curve: ReturnType<typeof createECDH>; auth: Buffer }
  >();
  const deliveries: Delivery[] = [];
  /** What a device's next requests get instead of 201. */
  const answers = new Map<string, () => Response | Promise<Response>>();

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const device = new URL(request.url).pathname.slice(1);
      const answer = answers.get(device);
      if (answer) return answer();
      const browser = browsers.get(device);
      if (!browser) return new Response(null, { status: 410 });
      checkSignature(request.headers.get("authorization"), server.url.origin);
      const text = decrypt(
        Buffer.from(await request.arrayBuffer()),
        browser.curve,
        browser.auth,
      );
      deliveries.push({
        device,
        headers: request.headers,
        message: JSON.parse(text) as PushMessage,
      });
      return new Response(null, { status: 201 });
    },
  });

  return {
    deliveries,
    answers,
    isPushService: (endpoint: string) => endpoint.startsWith(server.url.href),
    /** What a browser's `subscription.toJSON()` gives. */
    subscribe(device: string) {
      const curve = createECDH("prime256v1");
      const p256dh = curve.generateKeys("base64url");
      const auth = randomBytes(16);
      browsers.set(device, { curve, auth });
      return {
        endpoint: `${server.url.href}${device}`,
        keys: { p256dh, auth: auth.toString("base64url") },
      };
    },
    unsubscribe: (device: string) => browsers.delete(device),
    stop: () => server.stop(true),
  };
}

function decrypt(
  body: Buffer,
  browser: ReturnType<typeof createECDH>,
  auth: Buffer,
): string {
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  const sender = body.subarray(21, 21 + body.readUInt8(20));
  const record = body.subarray(21 + sender.length);
  if (record.length > recordSize) throw new Error("More than one record.");

  const hkdf = (secret: Buffer, salt: Buffer, info: Buffer, length: number) =>
    Buffer.from(hkdfSync("sha256", secret, salt, info, length));
  const secret = hkdf(
    browser.computeSecret(sender),
    auth,
    Buffer.concat([
      Buffer.from("WebPush: info\0"),
      browser.getPublicKey(),
      sender,
    ]),
    32,
  );
  const key = hkdf(
    secret,
    salt,
    Buffer.from("Content-Encoding: aes128gcm\0"),
    16,
  );
  const nonce = hkdf(
    secret,
    salt,
    Buffer.from("Content-Encoding: nonce\0"),
    12,
  );

  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(record.subarray(-16));
  const padded = Buffer.concat([
    decipher.update(record.subarray(0, -16)),
    decipher.final(),
  ]);
  const end = padded.lastIndexOf(2);
  if (padded.subarray(end + 1).some((byte) => byte !== 0)) {
    throw new Error("The padding is wrong.");
  }
  return padded.subarray(0, end).toString();
}

function checkSignature(header: string | null, audience: string): void {
  const [, token = "", key = ""] =
    /^vapid t=([^,]+), k=(.+)$/.exec(header ?? "") ?? [];
  const [head = "", claims = "", signature = ""] = token.split(".");
  const point = Buffer.from(key, "base64url");
  const publicKey = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
  const isValid = verify(
    "sha256",
    Buffer.from(`${head}.${claims}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
  const { aud, exp, sub } = JSON.parse(
    Buffer.from(claims, "base64url").toString(),
  );
  const inSeconds = exp - Date.now() / 1000;
  if (!isValid || aud !== audience || inSeconds <= 0 || inSeconds > 86_400) {
    throw new Error("The signature is wrong.");
  }
  if (!/^(https|mailto):/.test(sub)) throw new Error("There is no contact.");
}
