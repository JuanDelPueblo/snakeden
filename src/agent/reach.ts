import { connect } from "node:net";

/**
 * Whether the den answers over a new connection. The open one can outlive a change of the network for a
 * while, and says nothing about the new settings.
 *
 * On the machine that the den itself runs on, the den always answers. There, `outside` has to answer too.
 */
export async function reachDen({
  addresses,
  outside,
  timeoutMs = 10_000,
}: {
  addresses: string[];
  /** Something that isn't on this machine. */
  outside?: { host: string; port: number };
  timeoutMs?: number;
}): Promise<boolean> {
  const [answers, isOut] = await Promise.all([
    Promise.any(
      addresses.map(async (address) => {
        if (!(await isDen(address, timeoutMs))) throw new Error("No answer.");
      }),
    ).then(
      () => true,
      () => false,
    ),
    !outside || canConnect(outside, timeoutMs),
  ]);
  return answers && isOut;
}

/** Something else could answer there, for example the page of a router. */
async function isDen(address: string, timeoutMs: number): Promise<boolean> {
  const response = await fetch(`${address}/api/health`, {
    // One from before would be used again otherwise.
    keepalive: false,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const answer: unknown = await response.json();
  return (answer as { ok?: unknown } | null)?.ok === true;
}

const canConnect = (
  { host, port }: { host: string; port: number },
  timeoutMs: number,
) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port });
    const end = (result: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    // Looking up the name counts too, so the time limit of the socket alone isn't enough.
    const timer = setTimeout(() => end(false), timeoutMs);
    socket.once("connect", () => end(true));
    socket.once("error", () => end(false));
  });

/** Where a web address leads to. */
export function placeOf(
  url: string,
): { host: string; port: number } | undefined {
  const { hostname, port, protocol } = URL.parse(url) ?? {};
  if (!hostname) return undefined;
  return {
    host: hostname,
    port: Number(port) || (protocol === "http:" ? 80 : 443),
  };
}
