import { mkdtemp, rm } from "node:fs/promises";
import { createServer, isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { Problem } from "../../core/drivers.ts";
import { certificateProblem } from "../certificates.ts";

/**
 * The versioned path instead of /api/current. Every 25.10 release answers here with the same shapes,
 * and later releases translate their replies back to this version. (middlewared/main.py,
 * `_load_api_versions`, and api/base/server/legacy_api_method.py)
 */
const path = "/api/v25.10.0";

/** The types for browsers hide what Bun's WebSocket can do on top. */
const BunWebSocket = WebSocket as unknown as new (
  url: string | URL,
  options?: Bun.WebSocketOptions,
) => Bun.WebSocket;

export type Target = {
  /** The name of the machine, for error messages. */
  name: string;
  url: URL;
  certificateSha256?: string;
};

/** TrueNAS revokes a key that arrives without encryption, so no other protocol is ever allowed. */
export function socketUrl(address: string): URL {
  const url = new URL(address);
  if (url.protocol !== "https:" && url.protocol !== "wss:") {
    throw new Error("The TrueNAS address must start with https://.");
  }
  return new URL(`wss://${url.host}${path}`);
}

/** Opens a WebSocket. It only resolves when the certificate is the right one, before anything is sent. */
export async function openSocket(
  target: Target,
  signal: AbortSignal,
): Promise<Bun.WebSocket> {
  if (target.url.protocol !== "wss:") {
    throw new Error("Refusing to talk to TrueNAS without encryption.");
  }
  // An empty fingerprint must not switch the check off, so this compares with undefined.
  if (target.certificateSha256 === undefined) {
    // Said out loud, because NODE_TLS_REJECT_UNAUTHORIZED=0, which people set for another server,
    // would otherwise send the key to anyone.
    const tls = { rejectUnauthorized: true };
    return opened(new BunWebSocket(target.url, { tls }), target, signal);
  }
  return openPinned(target, target.certificateSha256, signal);
}

/**
 * Bun's WebSocket cannot pin a certificate. Its `checkServerIdentity` runs only after the normal
 * verification passed: a self-signed certificate never gets that far, and with
 * `rejectUnauthorized: false` its verdict is silently ignored. Passing the certificate as `ca` works
 * until it expires. So this opens the encrypted connection itself, compares the fingerprint, and lets
 * the WebSocket run inside that same connection, through a private Unix socket.
 */
async function openPinned(
  target: Target,
  pin: string,
  signal: AbortSignal,
): Promise<Bun.WebSocket> {
  const tls = await openTls(target, signal);
  try {
    const actual = tls.getPeerCertificate().fingerprint256;
    if (!actual || digits(actual) !== digits(pin)) {
      throw new Problem(
        `The certificate of ${target.name} has changed. If you renewed it, set certificate_sha256 in the machine list to ${actual ?? "the new fingerprint"} and restart SnakeDen. If you didn't, something else may be answering at this address.`,
      );
    }

    const folder = await mkdtemp(join(tmpdir(), "snakeden-"));
    const file = join(folder, "truenas.sock");
    const bridge = createServer({ allowHalfOpen: false }, (local) => {
      bridge.close();
      local.pipe(tls).pipe(local);
      local.on("error", () => tls.destroy());
      local.on("close", () => tls.destroy());
      tls.on("close", () => local.destroy());
    });
    try {
      const ready = Promise.withResolvers<void>();
      bridge.once("error", ready.reject);
      bridge.listen(file, ready.resolve);
      await ready.promise;
      const socket = new BunWebSocket(`ws+unix://${file}:${path}`, {
        headers: { Host: target.url.host },
      });
      return await opened(socket, target, signal);
    } finally {
      bridge.close();
      await rm(folder, { recursive: true, force: true });
    }
  } catch (error) {
    tls.destroy();
    throw error;
  }
}

function openTls(target: Target, signal: AbortSignal): Promise<TLSSocket> {
  const host = target.url.hostname.replace(/^\[|\]$/g, "");
  const socket = connectTls({
    host,
    port: Number(target.url.port || 443),
    servername: isIP(host) ? undefined : host,
    ALPNProtocols: ["http/1.1"],
    // The fingerprint check in openPinned replaces the normal verification.
    rejectUnauthorized: false,
  });
  return new Promise((resolve, reject) => {
    const fail = () => {
      socket.destroy();
      reject(unreachable(target));
    };
    // Stays attached, because an error without a listener would end the den.
    socket.on("error", fail);
    socket.once("close", fail);
    signal.addEventListener("abort", fail, { once: true });
    socket.once("secureConnect", () => {
      signal.removeEventListener("abort", fail);
      resolve(socket);
    });
  });
}

function opened(
  socket: Bun.WebSocket,
  target: Target,
  signal: AbortSignal,
): Promise<Bun.WebSocket> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      socket.terminate();
      reject(unreachable(target));
    };
    // A signal that aborted before this gives no event, and the server may stay silent for ever.
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    socket.addEventListener("open", () => {
      signal.removeEventListener("abort", abort);
      resolve(socket);
    });
    socket.addEventListener("error", (event) => {
      signal.removeEventListener("abort", abort);
      reject(refusal(event, target));
    });
    socket.addEventListener("close", () => reject(unreachable(target)));
  });
}

function refusal({ message, error }: ErrorEvent, target: Target): Problem {
  if (message.includes("TLS handshake failed")) {
    const { code } = (error ?? {}) as { code?: string };
    // A fingerprint would only hide these, until the certificate is renewed.
    if (code === "CERT_NOT_YET_VALID" || code === "CERT_HAS_EXPIRED") {
      return new Problem(certificateProblem(target.name, code)!);
    }
    return new Problem(
      `The certificate of ${target.name} couldn't be verified. Put its SHA-256 fingerprint in the machine list as certificate_sha256.`,
    );
  }
  // The web server of TrueNAS answers like this while the service behind it is down or restarting.
  if (/Expected 101 status code: 50[234]/.test(message)) {
    return new Problem(
      `${target.name} is on, but TrueNAS doesn't answer. Restart the machine if this lasts.`,
    );
  }
  if (message.includes("Expected 101")) {
    return new Problem(
      `The address of ${target.name} answers, but not as TrueNAS 25.10 or later. Check the TrueNAS url in the machine list.`,
    );
  }
  return unreachable(target);
}

function unreachable(target: Target): Problem {
  return new Problem(
    `${target.name} doesn't answer. Check that it's on and that its TrueNAS url in the machine list is right.`,
  );
}

function digits(fingerprint: string): string {
  return fingerprint.replaceAll(":", "").toUpperCase();
}
