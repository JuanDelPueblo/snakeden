import type { Server, ServerWebSocket } from "bun";
import { join } from "node:path";
import { databaseProblem } from "../../core/database.ts";
import { Problem } from "../../core/drivers.ts";
import type { Handler } from "../../core/http.ts";
import { logError } from "../../core/log.ts";
import { clientOf } from "../../core/login-limit.ts";
import type { MachineDoor } from "../../core/server.ts";
import { securityHeaders } from "../../core/web-files.ts";
import {
  type AgentMessage,
  type Join,
  type Connect,
  largestGreeting,
  largestMessage,
  isNewKind,
  parseGreeting,
  parseAgentMessage,
  protocolVersion,
  sharedProtocol,
} from "../../agent/protocol.ts";
import {
  hashOf,
  type KeyPair,
  newNonce,
  Seal,
  signText,
  transcript,
  verifyText,
  welcomeText,
} from "../../agent/seal.ts";
import type { Line } from "./link.ts";
import type { Pace } from "./pace.ts";

/** What the door needs to know about machines. */
export type Doorman = {
  /** Until somebody adds a machine, there is no door. */
  isOpen: () => boolean;
  keys: () => KeyPair;
  /** Where the den can be reached. */
  url: string;
  /** Uses up a one-time key for this public key, or says why that isn't possible. */
  join: (
    keyHash: string,
    agentKey: string,
  ) => { machineId: string } | { problem: string };
  /** The public key of a machine that may connect. */
  keyOf: (machineId: string) => string | undefined;
  /** Someone has proved to be this machine. `run` names the process, and is missing while it joins. */
  arrived: (machineId: string, line: Line, run?: string) => Guest;
};
export type Guest = {
  /** Throws when the message makes no sense. */
  hear: (message: AgentMessage) => void;
  left: () => void;
};

type Visitor = {
  client: string;
  /** Ends a connection that has proved nothing, without waiting for the other side. */
  drop?: () => void;
  nonce: string;
  timer?: Timer;
  /** Set when the greeting is over. */
  open?: { seal: Seal; machineId: string; guest: Guest };
};
type Socket = ServerWebSocket<Visitor>;

const mostWaiting = 256;
const mostWaitingOfOne = 4;
const countMs = 10_000;
/** Reports, steps, logs and signs of life together stay far below this. */
const mostMessages = 200;

const unknownMachine =
  "SnakeDen doesn't know this machine. Add it again in SnakeDen.";

export function machineDoor(
  doorman: Doorman,
  agentFolder: string,
  pace: Pace,
): MachineDoor {
  const waiting = new Set<Visitor>();

  const connect: Handler = (request, server) => {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return nothing();
    }
    const client = clientOf(
      server.requestIP(request)?.address,
      request.headers.get("x-forwarded-for"),
    );
    const ofClient = [...waiting].filter((one) => one.client === client);
    // Whoever opens many only drives out their own, and a real machine is done in a moment.
    if (ofClient.length >= mostWaitingOfOne) giveUp(ofClient[0]!);
    if (waiting.size >= mostWaiting) giveUp(waiting.values().next().value!);
    const visitor: Visitor = { client, nonce: newNonce() };
    waiting.add(visitor);
    // The server of the den knows nothing about what a socket carries.
    const upgraded = (server as unknown as Server<Visitor>).upgrade(request, {
      data: visitor,
    });
    // Bun answers an upgrade itself.
    if (upgraded) return undefined as unknown as Response;
    waiting.delete(visitor);
    return nothing();
  };

  function giveUp(visitor: Visitor): void {
    waiting.delete(visitor);
    visitor.drop?.();
  }

  function refuse(socket: Socket, problem: string): void {
    waiting.delete(socket.data);
    socket.send(JSON.stringify({ type: "refused", problem }));
    socket.close();
  }

  function greet(socket: Socket, text: string): void {
    const { data } = socket;
    clearTimeout(data.timer);
    waiting.delete(data);
    const greeting = readGreeting(text);
    if (greeting === "malformed") return socket.close();
    if (greeting === "other version") {
      return refuse(
        socket,
        "The program on this machine doesn't fit this version of SnakeDen. Run the command with --update.",
      );
    }

    const { publicKey: denKey, privateKey } = doorman.keys();
    const isJoin = greeting.type === "join";
    const agentKey = isJoin
      ? greeting.publicKey
      : doorman.keyOf(greeting.machineId);
    if (!agentKey) return refuse(socket, unknownMachine);
    const parts: Parameters<typeof transcript>[0] = {
      kind: greeting.type,
      denNonce: data.nonce,
      agentNonce: greeting.nonce,
      agentKey,
      denKey,
      subject: isJoin ? hashOf(greeting.key) : greeting.machineId,
      run: isJoin ? "" : greeting.run,
      protocol: greeting.protocol,
    };
    if (!verifyText(agentKey, transcript(parts, "agent"), greeting.signature)) {
      return refuse(
        socket,
        isJoin
          ? "The keys don't fit together. Get a new command in SnakeDen and run it."
          : unknownMachine,
      );
    }
    const joined = isJoin
      ? doorman.join(hashOf(greeting.key), agentKey)
      : { machineId: greeting.machineId };
    if ("problem" in joined) return refuse(socket, joined.problem);

    const { machineId } = joined;
    const { url } = doorman;
    const welcome = welcomeText(parts, { machineId, url });
    const own = { publicKey: denKey, privateKey };
    socket.send(
      JSON.stringify({
        type: "welcome",
        machineId,
        denKey,
        url,
        signature: signText(privateKey, denKey, welcome),
      }),
    );
    const seal = new Seal({ side: "den", own, other: agentKey, welcome });
    const line: Line = {
      send: (message) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(seal.close(message));
        }
      },
      received: () => seal.received,
      close: () => socket.close(),
    };
    listenFor(socket);
    data.open = {
      seal,
      machineId,
      guest: doorman.arrived(
        machineId,
        line,
        isJoin ? undefined : greeting.run,
      ),
    };
  }

  /** A proxy can keep a connection open whose other end is gone, so only sealed messages count. */
  function listenFor(socket: Socket): void {
    clearTimeout(socket.data.timer);
    // The other end is likely gone, so nobody would answer a polite goodbye.
    socket.data.timer = setTimeout(() => socket.terminate(), pace.silentMs);
  }

  /** How many messages a machine sent since `from`. A new connection doesn't start from zero. */
  const counts = new Map<string, { count: number; from: number }>();
  function saysTooMuch(machineId: string): boolean {
    const now = performance.now();
    const last = counts.get(machineId);
    const isCurrent = last !== undefined && now - last.from <= countMs;
    const { count, from } = isCurrent ? last : { count: 0, from: now };
    counts.set(machineId, { count: count + 1, from });
    return count >= mostMessages;
  }

  function hear(socket: Socket, text: string): void {
    const { seal, guest, machineId } = socket.data.open!;
    try {
      if (saysTooMuch(machineId)) throw new Error("It says too much.");
      const opened = seal.open(text);
      listenFor(socket);
      // A home den can be one version behind the agents, and nothing depends on what it doesn't know.
      if (isNewKind(opened)) return;
      const message = parseAgentMessage(opened);
      guest.hear(message);
    } catch (error) {
      socket.close();
      logRarely(machineId, error);
    }
  }

  const loggedAt = new Map<string, number>();
  /** The agent connects again and may say the same. */
  function logRarely(machineId: string, error: unknown): void {
    const now = performance.now();
    if (now - (loggedAt.get(machineId) ?? -Infinity) < 60 * 60_000) return;
    loggedAt.set(machineId, now);
    logError(`The agent of ${machineId} broke the rules`, error);
  }

  const file =
    (name: string, type: string): Handler =>
    async () => {
      const found = Bun.file(join(agentFolder, name));
      return (await found.exists())
        ? new Response(found, { headers: { "Content-Type": type } })
        : nothing();
    };

  const websocket: Bun.WebSocketHandler<Visitor> = {
    maxPayloadLength: largestMessage,
    backpressureLimit: 1024 * 1024,
    closeOnBackpressureLimit: true,
    // The timers here end silent lines sooner.
    idleTimeout: 120,
    open(socket) {
      const { data } = socket;
      if (!waiting.has(data)) return socket.terminate();
      data.drop = () => socket.terminate();
      data.timer = setTimeout(() => giveUp(data), pace.greetingMs);
      socket.send(
        JSON.stringify({
          type: "hello",
          protocol: protocolVersion,
          nonce: data.nonce,
        }),
      );
    },
    message(socket, message) {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (typeof message !== "string") return socket.close();
      if (socket.data.open) return hear(socket, message);
      if (Buffer.byteLength(message) > largestGreeting) return socket.close();
      try {
        greet(socket, message);
      } catch (error) {
        if (error instanceof Problem) return refuse(socket, error.message);
        logError("A machine couldn't connect", error);
        refuse(
          socket,
          databaseProblem(error) ??
            "Something unexpected went wrong. The log of SnakeDen has the details.",
        );
      }
    },
    close({ data }) {
      clearTimeout(data.timer);
      waiting.delete(data);
      data.open?.guest.left();
    },
  };

  const guarded =
    (handler: Handler): Handler =>
    async (request, server) => {
      const isRead = request.method === "GET" || request.method === "HEAD";
      const response =
        isRead && doorman.isOpen() ? await handler(request, server) : nothing();
      if (!response) return response;
      response.headers.set("Cache-Control", "no-store");
      for (const [name, value] of Object.entries(securityHeaders)) {
        response.headers.set(name, value);
      }
      return response;
    };

  const program = (architecture: string) =>
    guarded(file(`snakeden-${architecture}.gz`, "application/gzip"));
  return {
    routes: {
      "/agent/connect": guarded(connect),
      "/agent/install.sh": guarded(
        file("install.sh", "text/x-shellscript; charset=utf-8"),
      ),
      "/agent/program/x64.gz": program("x64"),
      "/agent/program/arm64.gz": program("arm64"),
      // Otherwise the page of the web app would be the answer.
      "/agent/*": guarded(() => nothing()),
    },
    websocket: websocket as unknown as MachineDoor["websocket"],
  };
}

/** Nothing about a wrong one goes to the log, because it may have a one-time key. */
function readGreeting(
  text: string,
): Join | Connect | "malformed" | "other version" {
  try {
    const value: unknown = JSON.parse(text);
    const { protocol } = Object(value);
    if (sharedProtocol(Number(protocol)) !== protocol) return "other version";
    return parseGreeting(value);
  } catch {
    return "malformed";
  }
}

const plain = (text: string, status: number) =>
  new Response(`${text}\n`, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
const nothing = () => plain("Not found", 404);
