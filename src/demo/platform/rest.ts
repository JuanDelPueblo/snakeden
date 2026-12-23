/** The rest of Node for the demo. */
import { createECDH } from "./crypto.ts";

/** `node:async_hooks`. The demo has no command line, so nobody but the person in front of it asks. */
export class AsyncLocalStorage {
  run<Result>(_: unknown, work: () => Result): Result {
    return work();
  }
  getStore(): undefined {}
}

/** `node:net` */
export const isIPv4 = (text: string): boolean =>
  /^((25[0-5]|2[0-4]\d|1?\d?\d)(\.|$)){4}$/.test(text) && !text.endsWith(".");
export const isIPv6 = (text: string): boolean =>
  /^[\da-f:.]+$/i.test(text) && URL.canParse(`http://[${text}]`);
export const isIP = (text: string): number =>
  isIPv4(text) ? 4 : isIPv6(text) ? 6 : 0;

/** `node:dns/promises`. A page can't ask. */
export async function lookup(name: string): Promise<never> {
  throw new Error(`${name} has no address.`);
}

/** `web-push`. The keys are as good as those of `crypto.ts`, and nothing is ever sent. */
export function generateVAPIDKeys() {
  const curve = createECDH("prime256v1");
  const publicKey = curve.generateKeys("base64url");
  return { publicKey, privateKey: curve.getPrivateKey("base64url") };
}
export const generateRequestDetails = ({ endpoint }: { endpoint: string }) => ({
  ...{ endpoint, headers: {}, body: null },
});

/** `node:zlib`. Nothing in the page asks for a zipped answer. */
export const constants = {};
export function createGzip(): never {
  throw new Error("The demo doesn't zip anything.");
}
