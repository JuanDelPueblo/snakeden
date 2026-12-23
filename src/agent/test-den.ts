import type { ServerWebSocket } from "bun";
import {
  type Connect,
  type DenMessage,
  type HelperMessage,
  type Join,
  parseGreeting,
  parseHelperMessage,
} from "./protocol.ts";
import {
  hashOf,
  type KeyPair,
  newKeyPair,
  newNonce,
  Seal,
  signText,
  transcript,
  verifyText,
  welcomeText,
} from "./seal.ts";

/** Another den, which tests can also make behave badly. */
export type TestDen = ReturnType<typeof startTestDen>;

export function startTestDen(options: {
  keys?: KeyPair;
  /** The public keys of the machines that may connect. */
  machines?: Record<string, string>;
  /** What it tells as its address. */
  url?: string;
  refuse?: string;
  /** Changes what it says in the greeting. */
  welcome?: (message: Record<string, unknown>) => unknown;
  /** The key to sign with, when it isn't its own. */
  signWith?: KeyPair;
  /** What it sends to a machine that has just joined. */
  joined?: DenMessage;
  port?: number;
  silent?: boolean;
  tls?: Bun.TLSOptions;
}) {
  const keys = options.keys ?? newKeyPair();
  const machines = { ...options.machines };
  const greetings: (Join | Connect)[] = [];
  const heard: HelperMessage[] = [];
  let line: { socket: ServerWebSocket<Data>; seal: Seal } | undefined;
  type Data = { nonce: string; seal?: Seal };

  const server = Bun.serve<Data>({
    port: options.port ?? 0,
    tls: options.tls,
    fetch: (request, server) =>
      server.upgrade(request, { data: { nonce: newNonce() } })
        ? undefined
        : new Response("Not found", { status: 404 }),
    websocket: {
      open(socket) {
        const { nonce } = socket.data;
        socket.send(JSON.stringify({ type: "hello", protocol: 1, nonce }));
      },
      message(socket, data) {
        const text = String(data);
        if (socket.data.seal) {
          const message = parseHelperMessage(socket.data.seal.open(text));
          heard.push(message);
          if (message.type === "report" && !options.silent) {
            send({ type: "heard" });
          }
        } else greet(socket, parseGreeting(JSON.parse(text)));
      },
      close(socket) {
        if (line?.socket === socket) line = undefined;
      },
    },
  });
  const url =
    options.url ??
    `${options.tls ? "https" : "http"}://localhost:${server.port}`;

  function greet(socket: ServerWebSocket<Data>, greeting: Join | Connect) {
    greetings.push(greeting);
    if (options.refuse) {
      socket.send(JSON.stringify({ type: "refused", problem: options.refuse }));
      return socket.close();
    }
    const isJoin = greeting.type === "join";
    const helperKey = isJoin
      ? greeting.publicKey
      : machines[greeting.machineId]!;
    const machineId = isJoin ? "home-server" : greeting.machineId;
    const parts = {
      kind: greeting.type,
      denNonce: socket.data.nonce,
      helperNonce: greeting.nonce,
      helperKey,
      denKey: keys.publicKey,
      subject: isJoin
        ? `${hashOf(greeting.key)} ${greeting.peripheryKey ?? ""}`
        : machineId,
      run: isJoin ? "" : greeting.run,
    };
    if (
      !verifyText(helperKey, transcript(parts, "helper"), greeting.signature)
    ) {
      // For example for another den.
      return socket.close();
    }
    if (isJoin) machines[machineId] = helperKey;
    const text = welcomeText(parts, { machineId, url });
    const signer = options.signWith ?? keys;
    const welcome = {
      type: "welcome",
      machineId,
      denKey: keys.publicKey,
      url,
      signature: signText(signer.privateKey, signer.publicKey, text),
    };
    socket.send(JSON.stringify(options.welcome?.(welcome) ?? welcome));
    const seal = new Seal({
      side: "den",
      own: keys,
      other: helperKey,
      welcome: text,
    });
    socket.data.seal = seal;
    line = { socket, seal };
    if (isJoin && options.joined) send(options.joined);
  }

  function send(message: unknown) {
    line!.socket.send(line!.seal.close(message));
  }

  return {
    keys,
    port: server.port!,
    url,
    greetings,
    heard,
    machines,
    send,
    /** Sends a request as the real den does. */
    request: (id: string, request: unknown, after?: number) =>
      send({
        type: "request",
        id,
        after: after ?? line!.seal.received,
        request,
      }),
    /** Sends text without a seal of its own. */
    sendRaw: (text: string) => line!.socket.send(text),
    seal: (message: unknown) => line!.seal.close(message),
    hangUp: () => line?.socket.terminate(),
    isConnected: () => line !== undefined,
    jobs: (id: string) =>
      heard.flatMap((one) =>
        one.type === "job" && one.job.id === id ? [one.job] : [],
      ),
    stop: () => server.stop(true),
  };
}

/** Waits for something that happens soon. */
export async function until<T>(
  look: () => T | undefined | false,
  ms = 5000,
): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const found = look();
    if (found) return found;
    if (performance.now() > end) throw new Error("It didn't happen in time.");
    await Bun.sleep(5);
  }
}
