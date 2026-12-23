import {
  type DenMessage,
  type AgentMessage,
  type Job,
  largestMessage,
  longestDelayMs,
  parseAnswer,
  parseDenMessage,
  parseHello,
  parseAgentMessage,
  protocolVersion,
  type Report,
  type Request,
} from "./protocol.ts";
import {
  hashOf,
  type KeyPair,
  newNonce,
  Seal,
  signText,
  transcript,
  verifyText,
  welcomeText,
} from "./seal.ts";
import { addressesOf, type State, type Store } from "./store.ts";
import { AgentProblem } from "./system.ts";

/** Checks an address of the den. Without TLS, only the same machine is allowed. */
export function denAddress(value: string): string | undefined {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) {
    return undefined;
  }
  if (url.pathname !== "/") return undefined;
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  return url.protocol === "https:" || (url.protocol === "http:" && local)
    ? url.origin
    : undefined;
}

/** Why there is no connection. The message is for a terminal and for the log. */
export class LineProblem extends AgentProblem {
  readonly refused: boolean;
  constructor(message: string, refused = false) {
    super(message);
    this.refused = refused;
  }
}

export type Greeting = { keys: KeyPair; denKey: string } & (
  | { kind: "join"; key: string }
  | { kind: "connect"; machineId: string; run: string }
);

/** A connection on which both sides have proved who they are. */
export type Line = {
  machineId: string;
  /** Where the den says that it can be reached. */
  url: string;
  send(message: AgentMessage): void;
  /** What the network hasn't taken yet. */
  waitingBytes(): number;
  /** Whether a request that names `after` can't have been held back for long. */
  isFresh(after: number): boolean;
  close(why: string): void;
  /** Resolves with the reason. */
  closed: Promise<string>;
};

export function openLine(options: {
  address: string;
  greeting: Greeting;
  receive: (message: unknown, line: Line) => void;
  timeoutMs?: number;
}): Promise<Line> {
  const { address, greeting, receive } = options;
  const { keys, denKey } = greeting;
  const agentNonce = newNonce();
  const { promise, resolve, reject } = Promise.withResolvers<Line>();
  const closed = Promise.withResolvers<string>();
  let signed: Parameters<typeof transcript>[0] | undefined;
  let open: { seal: Seal; line: Line } | undefined;
  let over = false;

  const socket = new WebSocket(
    `${address.replace(/^http/, "ws")}/agent/connect`,
  );
  const end = (problem: LineProblem) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    // A dead line would never confirm a polite goodbye.
    if (socket.readyState === WebSocket.OPEN) socket.close();
    setTimeout(
      () => (socket as unknown as { terminate(): void }).terminate(),
      1000,
    ).unref();
    reject(problem);
    closed.resolve(problem.message);
  };
  const timer = setTimeout(
    () => end(new LineProblem(`${address} didn't answer in time.`)),
    options.timeoutMs ?? 15_000,
  );

  function greet(message: unknown) {
    const { nonce: denNonce } = parseHello(message);
    signed = {
      kind: greeting.kind,
      denNonce,
      agentNonce,
      agentKey: keys.publicKey,
      denKey,
      subject:
        greeting.kind === "join" ? hashOf(greeting.key) : greeting.machineId,
      run: greeting.kind === "join" ? "" : greeting.run,
    };
    const signature = signText(
      keys.privateKey,
      keys.publicKey,
      transcript(signed, "agent"),
    );
    const shared = { protocol: protocolVersion, nonce: agentNonce, signature };
    socket.send(
      JSON.stringify(
        greeting.kind === "join"
          ? {
              type: "join",
              key: greeting.key,
              publicKey: keys.publicKey,
              ...shared,
            }
          : {
              type: "connect",
              machineId: greeting.machineId,
              run: greeting.run,
              ...shared,
            },
      ),
    );
  }

  function check(message: unknown, parts: NonNullable<typeof signed>) {
    const answer = parseAnswer(message);
    if (answer.type === "refused") {
      throw new LineProblem(answer.problem, true);
    }
    const text = welcomeText(parts, answer);
    if (
      answer.denKey !== denKey ||
      (greeting.kind === "connect" &&
        answer.machineId !== greeting.machineId) ||
      !verifyText(denKey, text, answer.signature)
    ) {
      throw new LineProblem(
        `What answers at ${address} isn't the den of this machine, because it has another key.`,
      );
    }
    clearTimeout(timer);
    const seal = new Seal({
      side: "agent",
      own: keys,
      other: denKey,
      welcome: text,
    });
    const line = sealedLine({
      machineId: answer.machineId,
      url: answer.url,
      send: (message) => {
        if (!over) socket.send(seal.close(message));
      },
      waitingBytes: () => socket.bufferedAmount,
      close: (why) => end(new LineProblem(why)),
      closed: closed.promise,
    });
    open = { seal, line };
    resolve(line);
  }

  socket.onmessage = ({ data }) => {
    if (over) return;
    try {
      if (typeof data !== "string" || data.length > largestMessage) {
        throw new Error("The message is too large, or isn't text.");
      }
      if (open) {
        const message = open.seal.open(data);
        receive(message, open.line);
      } else if (signed) check(JSON.parse(data), signed);
      else greet(JSON.parse(data));
    } catch (error) {
      end(
        error instanceof LineProblem
          ? error
          : new LineProblem(
              `${address} sent something that doesn't belong here: ${(error as Error).message}`,
            ),
      );
    }
  };
  // Bun puts the reason only in this event, and closes afterwards.
  socket.onerror = (event) =>
    end(explain(address, (event as ErrorEvent).message ?? ""));
  socket.onclose = ({ reason }) =>
    end(
      new LineProblem(
        `${address} closed the connection${reason ? `: ${JSON.stringify(reason)}` : "."}`,
      ),
    );
  return promise;
}

/** Remembers when messages were sent, and holds back those that are too large. */
function sealedLine(line: Omit<Line, "isFresh">): Line {
  let sent = 0;
  /** The last message that was sent too long ago. */
  let expired = 0;
  const recent: { number: number; at: number }[] = [];
  const forgetOld = () => {
    // The clock of the machine can jump, but this one only goes on.
    const oldest = performance.now() - longestDelayMs;
    while (recent[0] && recent[0].at < oldest) {
      expired = recent.shift()!.number;
    }
  };
  return {
    ...line,
    send(message) {
      // Quotes grow when the text goes into the sealed message.
      const size = Buffer.byteLength(JSON.stringify(JSON.stringify(message)));
      if (size > largestMessage - 200) {
        console.error(`A ${message.type} is too large to send.`);
        return;
      }
      forgetOld();
      recent.push({ number: ++sent, at: performance.now() });
      line.send(message);
    },
    isFresh(after) {
      forgetOld();
      return after <= sent && after + 1 > expired;
    },
  };
}

function explain(address: string, message: string): LineProblem {
  if (/not yet valid|expired/i.test(message)) {
    return new LineProblem(
      `The certificate of ${address} isn't valid at ${new Date().toISOString()}, the time on this machine. The clock is probably wrong. Check it with "timedatectl", and otherwise renew the certificate.`,
    );
  }
  if (/certificate|TLS|SSL/i.test(message)) {
    return new LineProblem(
      `This machine doesn't trust the certificate of ${address} (${message}). If it's from an authority of your own, put its certificate into /etc/pki/ca-trust/source/anchors and run "update-ca-trust".`,
    );
  }
  return new LineProblem(
    `Couldn't connect to ${address} (${message || "no reason given"}). If something stands before the den, it must let WebSockets through.`,
  );
}

const defaultTiming = {
  reportMs: 60_000,
  aliveMs: 20_000,
  silenceMs: 90_000,
  firstWaitMs: 1000,
  longestWaitMs: 60_000,
  refusedMs: 5 * 60_000,
};
export type Timing = typeof defaultTiming;

/** Keeps the machine connected to its den, for as long as the service runs. */
export class Connection {
  private readonly options: ConnectionOptions;
  private readonly timing: Timing;
  /** A copy of this machine makes another one. */
  private readonly run = newNonce();
  private line: Line | undefined;
  /** How many reports with a new look for updates were sent. */
  private looks = 0;
  private silence: ReturnType<typeof setTimeout> | undefined;
  private heard = false;

  constructor(options: ConnectionOptions) {
    this.options = options;
    this.timing = { ...defaultTiming, ...options.timing };
  }

  /** Ends when `signal` says so, or throws when the machine has no usable keys. */
  async keep(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      const state = this.options.store.read();
      if (!state) throw new AgentProblem("This machine hasn't joined a den.");
      const found = await this.connect(state, signal);
      if (typeof found === "object") {
        if (await this.serve(found.line, found.address, signal)) failures = 0;
      }
      if (signal.aborted) return;
      const { refusedMs, firstWaitMs, longestWaitMs } = this.timing;
      const wait =
        found === "refused"
          ? refusedMs
          : Math.min(longestWaitMs, firstWaitMs * 2 ** failures++);
      await sleep(wait * (1 + Math.random() / 4), signal);
    }
  }

  /** Nothing happens without a line. The next one starts with a new report. */
  send(message: AgentMessage): void {
    this.line?.send(message);
  }

  sendJob(job: Job): void {
    this.send({ type: "job", job });
  }

  get isOpen(): boolean {
    return this.line !== undefined;
  }

  waitingBytes(): number {
    return this.line?.waitingBytes() ?? 0;
  }

  /** Reads everything and sends it. Throws when that isn't possible. */
  async sendReport(findUpdates: boolean): Promise<void> {
    const looks = this.looks;
    const report = await this.options.readReport(findUpdates);
    // Another one has overtaken it with a newer look for updates.
    if (!findUpdates && looks !== this.looks) return;
    if (findUpdates) this.looks++;
    const { line } = this;
    if (!line) return;
    line.send(parseAgentMessage({ type: "report", report }));
    // The den answers each report. While one is being read, silence means nothing.
    this.silence ??= setTimeout(
      () => line.close("The den doesn't answer anymore."),
      this.timing.silenceMs,
    );
  }

  private async connect(
    state: State,
    signal: AbortSignal,
  ): Promise<{ line: Line; address: string } | "refused" | "failed"> {
    let result: "refused" | "failed" = "failed";
    for (const address of addressesOf(state)) {
      if (signal.aborted) break;
      try {
        const line = await openLine({
          address,
          greeting: {
            kind: "connect",
            machineId: state.machineId,
            keys: state.keys,
            denKey: state.denKey,
            run: this.run,
          },
          receive: (message, from) => this.receive(message, from, address),
        });
        const told = denAddress(line.url);
        // This one has proved itself, so it stays until the one that the den tells has done so too.
        try {
          this.options.store.saveAddresses(state, [
            ...new Set([told ?? address, address]),
          ]);
        } catch (error) {
          // With a full disk, the den should still hear about it.
          console.error("Couldn't save the address of the den:", error);
        }
        return { line, address };
      } catch (error) {
        if (!(error instanceof LineProblem)) throw error;
        console.error(error.message);
        if (error.refused) result = "refused";
      }
    }
    return result;
  }

  /** Whether the den has heard something on it. */
  private async serve(
    line: Line,
    address: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    console.log(`Connected to ${address}`);
    this.line = line;
    this.heard = false;
    const stop = () => line.close("The program ends.");
    signal.addEventListener("abort", stop);
    let reading = false;
    const report = async () => {
      if (reading) return;
      reading = true;
      try {
        await this.sendReport(false);
      } catch (error) {
        console.error("Couldn't read the state of the machine:", error);
      } finally {
        reading = false;
      }
    };
    // What the first report says has ended, the den wants to see. A slow Docker must not hold it up.
    void Promise.race([this.options.opened?.(), sleep(5000)]).then(report);
    const reports = setInterval(() => void report(), this.timing.reportMs);
    const alive = setInterval(
      () => line.send({ type: "alive" }),
      this.timing.aliveMs,
    );
    if (signal.aborted) stop();

    const reason = await line.closed;
    clearInterval(reports);
    clearInterval(alive);
    this.hear();
    signal.removeEventListener("abort", stop);
    this.line = undefined;
    this.options.changed?.(undefined);
    console.log(`Disconnected: ${reason}`);
    return this.heard;
  }

  private hear() {
    clearTimeout(this.silence);
    this.silence = undefined;
  }

  private receive(value: unknown, line: Line, address: string): void {
    // The first one can arrive before `serve` begins.
    this.line = line;
    this.hear();
    let message: DenMessage;
    try {
      message = parseDenMessage(value);
    } catch (error) {
      console.error("Didn't understand the den:", (error as Error).message);
      refuseUnreadable(value, line);
      return;
    }
    if (message.type === "heard") {
      this.heard = true;
      this.options.changed?.(address);
    } else if (message.type === "request") {
      this.options.receive(message.id, message.request, {
        fresh: line.isFresh(message.after),
      });
    } else this.options.hear?.(message);
  }
}

export type ConnectionOptions = {
  store: Store;
  readReport(findUpdates: boolean): Promise<Report>;
  receive(id: string, request: Request, arrival: { fresh: boolean }): void;
  /** Everything from the den that isn't a request and needs no answer. */
  hear?(message: Exclude<DenMessage, { type: "request" | "heard" }>): void;
  /** Called on each new line. The first report waits for it, but not for long. */
  opened?(): Promise<void>;
  /** The address on which the den has answered just now, or undefined when the line is gone. */
  changed?(address: string | undefined): void;
  timing?: Partial<Timing>;
};

/** A den that is newer can ask for something that isn't known here. It should hear that. */
function refuseUnreadable(value: unknown, line: Line): void {
  const { type, id, request } = (value ?? {}) as Record<string, unknown>;
  if (type !== "request") return;
  const answer = (kind: unknown) =>
    parseAgentMessage({
      type: "job",
      job: {
        id,
        kind,
        status: "failed",
        problem: "This machine can't do that. Update SnakeDen's program on it.",
      },
    });
  for (const kind of [(request as { kind?: unknown } | null)?.kind, "report"]) {
    try {
      // The den knows its request by the id. For an unknown kind, any known one has to do.
      return line.send(answer(kind));
    } catch {
      // The kind is unknown, or the id isn't one.
    }
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}
