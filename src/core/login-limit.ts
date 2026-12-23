import { isIP } from "node:net";
import { denNetworkRange } from "../config/compose.ts";

const freeAttempts = 5;
const longestWaitMs = 5 * 60 * 1000;
const forgetAfterMs = 60 * 60 * 1000;
const mostClients = 10_000;

type Failures = { count: number; lastAt: number };

/**
 * Makes a client wait longer after each wrong password, up to five minutes. Every client counts by
 * itself, because a shared count would let a stranger lock everybody out.
 */
export class LoginLimit {
  private readonly clients = new Map<string, Failures>();

  /** How long this client must wait before it may try a password. */
  waitMs(client: string, now = Date.now()): number {
    const failures = this.clients.get(client);
    if (!failures || failures.count < freeAttempts) return 0;
    const wait = Math.min(
      1000 * 2 ** (failures.count - freeAttempts),
      longestWaitMs,
    );
    return Math.max(0, failures.lastAt + wait - now);
  }

  failed(client: string, now = Date.now()): void {
    const known = this.clients.get(client);
    const count =
      known && now - known.lastAt < forgetAfterMs ? known.count + 1 : 1;
    // Deleting first keeps the map in the order of the last failure.
    this.clients.delete(client);
    this.clients.set(client, { count, lastAt: now });
    if (this.clients.size > mostClients) {
      this.clients.delete(this.clients.keys().next().value!);
    }
  }

  succeeded(client: string): void {
    this.clients.delete(client);
  }
}

const { traefik } = denNetworkRange;
const denNetworkStart = traefik.slice(0, traefik.lastIndexOf(".") + 1);

/**
 * Names the client that a request comes from. Behind a reverse proxy, every connection comes from
 * the proxy, which adds the address it saw to the end of `X-Forwarded-For`. Everything before that
 * last entry comes from the client and can be made up. The header counts only when the connection
 * comes from a private address, where a reverse proxy lives. That includes the 100.64.0.0/10 range of
 * private networks such as Tailscale. In the network that the agent makes for the den, only Traefik counts.
 */
export function clientOf(
  peer: string | undefined,
  forwardedFor: string | null,
): string {
  const direct = peer?.replace(/^::ffff:/, "") ?? "unknown";
  if (!isPrivate(direct)) return group(direct);
  if (direct.startsWith(denNetworkStart) && direct !== traefik) return direct;
  const last = forwardedFor?.split(",").at(-1)?.trim() ?? "";
  return group(isIP(last) ? last.replace(/^::ffff:/, "") : direct);
}

function isPrivate(address: string): boolean {
  return /^(127\.|10\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd]|fe80:)/i.test(
    address,
  );
}

/**
 * One person easily gets a whole /48 network with IPv6. That is 65,536 networks of the usual size, and
 * going through them would push every count out of the memory. So all of it counts as one client.
 */
function group(address: string): string {
  if (isIP(address) !== 6) return address;
  const [head = "", tail] = address.toLowerCase().split("%")[0]!.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(zeros).fill("0"), ...right];
  return `${groups.slice(0, 3).join(":")}::/48`;
}
