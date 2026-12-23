import { isIPv6 } from "node:net";

/** An address as one large number. */
function toNumber(address: string): bigint {
  if (!isIPv6(address)) {
    return address
      .split(".")
      .reduce((sum, part) => sum * 256n + BigInt(part), 0n);
  }
  // This writes an address with IPv4 at its end like the others.
  const plain = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [left = "", right] = plain.split("::");
  const groups = (text: string) => (text ? text.split(":") : []);
  const before = groups(left);
  const after = groups(right ?? "");
  const zeros = Array<string>(8 - before.length - after.length).fill("0");
  return [...before, ...zeros, ...after].reduce(
    (sum, group) => sum * 65536n + BigInt(`0x${group}`),
    0n,
  );
}

function toText(value: bigint, isVersion6: boolean): string {
  const [count, bits] = isVersion6 ? [8, 16n] : [4, 8n];
  const parts = Array.from(
    { length: count },
    (_, i) => (value >> (BigInt(count - 1 - i) * bits)) & ((1n << bits) - 1n),
  );
  return isVersion6
    ? new URL(
        `http://[${parts.map((part) => part.toString(16)).join(":")}]`,
      ).hostname.slice(1, -1)
    : parts.join(".");
}

/** The network that an address such as "192.0.2.10/24" is in. A single address stays as it is. */
export function networkOf(text: string): string {
  const [address = "", size] = text.split("/");
  if (size === undefined) return address;
  const isVersion6 = isIPv6(address);
  const rest = BigInt((isVersion6 ? 128 : 32) - Number(size));
  const first = (toNumber(address) >> rest) << rest;
  return `${toText(first, isVersion6)}/${size}`;
}

export const isVersion6 = (text: string) => text.includes(":");

/**
 * The same text for everything that is the same client, such as "192.0.2.10/24" and "192.0.2.0/24", or two
 * spellings of an address of version 6. NFS refuses a folder that names one twice.
 */
export function clientKey(text: string): string {
  const all = isVersion6(text) ? "128" : "32";
  return networkOf(text.includes("/") ? text : `${text}/${all}`);
}

/** Whether everybody in the second one is also in the first one. */
export function covers(network: string, client: string): boolean {
  if (isVersion6(network) !== isVersion6(client)) return false;
  const [, size = "0"] = clientKey(network).split("/");
  const [address, own = "0"] = clientKey(client).split("/");
  return (
    Number(own) >= Number(size) &&
    networkOf(`${address}/${size}`) === clientKey(network)
  );
}
