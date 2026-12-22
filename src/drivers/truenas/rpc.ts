import { Problem } from "../../core/drivers.ts";
import { openSocket, type Target } from "./socket.ts";

/** Dates arrive as milliseconds (truenas_api_client/ejson.py). */
export type DateReply = { $date: number };

/** The connection ended before the answer came. The request may or may not have been carried out. */
export class ConnectionLost extends Error {
  override name = "ConnectionLost";
}

/** TrueNAS answered with an error. */
export class RpcError extends Error {
  override name = "RpcError";
  constructor(
    message: string,
    /** For example "ENOMEM". Empty when TrueNAS gave none. */
    readonly errname = "",
    /** The mistakes in the request: the field, the message and the real error number. */
    readonly extra: [string | null, string, number][] = [],
  ) {
    super(message);
  }
}

/** No answer came in time. What was asked for may still happen. */
export class AnswerLate extends RpcError {
  override name = "AnswerLate";
}

/** The key or the user was refused. Trying again soon would only use up login attempts. */
export class LoginRefused extends Problem {}

export type Call = <Result>(
  method: string,
  params?: unknown[],
  timeoutMs?: number,
) => Promise<Result>;

export type Rpc = {
  call: Call;
  /** Calls `onEvent` with the changed fields each time TrueNAS reports something in `collection`. */
  subscribe(
    collection: string,
    onEvent: (fields: unknown) => void,
  ): Promise<void>;
  /** Resolves when the connection is over, whoever ended it. */
  closed: Promise<void>;
  close(): void;
};

type Message = {
  id?: number;
  result?: unknown;
  error?: {
    message: string;
    data?: { errname?: string; reason?: string; extra?: unknown };
  };
  method?: string;
  params?: { collection?: string; fields?: unknown };
};

const openTimeoutMs = 15_000;
const callTimeoutMs = 60_000;
/** Shorter than the 60 seconds after which nginx on TrueNAS ends a silent connection. */
const pingEveryMs = 30_000;
const pingTimeoutMs = 10_000;

/** Speaks JSON-RPC 2.0 as in middlewared/api/base/server/ws_handler/rpc.py. */
export async function connect(
  target: Target,
  signal: AbortSignal,
  resubscribeAfterMs = 60_000,
): Promise<Rpc> {
  const socket = await openSocket(
    target,
    AbortSignal.any([signal, AbortSignal.timeout(openTimeoutMs)]),
  );

  let nextId = 1;
  let over = false;
  const answers = new Map<number, (message: Message | null) => void>();
  const listeners = new Map<string, (fields: unknown) => void>();
  const timers = new Set<Timer>();
  const closed = Promise.withResolvers<void>();

  function close() {
    if (over) return;
    over = true;
    clearInterval(pings);
    for (const timer of timers) clearTimeout(timer);
    socket.terminate();
    for (const answer of answers.values()) answer(null);
    closed.resolve();
  }

  function call<Result>(
    method: string,
    params: unknown[] = [],
    timeoutMs = callTimeoutMs,
  ): Promise<Result> {
    if (over) return Promise.reject(new ConnectionLost());
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        answers.delete(id);
        reject(new AnswerLate("TrueNAS took too long to answer."));
      }, timeoutMs);
      answers.set(id, (message) => {
        clearTimeout(timer);
        answers.delete(id);
        if (!message) return reject(new ConnectionLost());
        if (!message.error) return resolve(message.result as Result);
        const { data, message: summary } = message.error;
        // Some errors have an object there instead (`CallError` in middlewared/service_exception.py).
        const extra = Array.isArray(data?.extra) ? data.extra : [];
        reject(new RpcError(data?.reason ?? summary, data?.errname, extra));
      });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  function receive(message: Message) {
    if (message.id != null) return answers.get(message.id)?.(message);
    const collection = message.params?.collection ?? "";
    if (message.method === "collection_update") {
      listeners.get(collection)?.(message.params?.fields);
    } else if (message.method === "notify_unsubscribed") {
      // A source such as the live statistics ends its subscriptions when it fails.
      subscribeAgain(collection);
    }
  }

  function subscribeAgain(collection: string) {
    if (over) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      // Without another try, the last numbers would stay on screen as if they were new.
      call("core.subscribe", [collection]).catch(() =>
        subscribeAgain(collection),
      );
    }, resubscribeAfterMs);
    timers.add(timer);
  }

  socket.addEventListener("close", close);
  socket.addEventListener("message", (event) => {
    try {
      receive(JSON.parse(String(event.data)));
    } catch {
      close();
    }
  });
  const pings = setInterval(() => {
    call("core.ping", [], pingTimeoutMs).catch(close);
  }, pingEveryMs);
  signal.addEventListener("abort", close, { once: true });
  closed.promise.then(() => signal.removeEventListener("abort", close));
  // The connection can end between opening and the first listener.
  if (socket.readyState !== WebSocket.OPEN) close();

  return {
    call,
    async subscribe(collection, onEvent) {
      listeners.set(collection, onEvent);
      await call("core.subscribe", [collection]);
    },
    closed: closed.promise,
    close,
  };
}

/**
 * Logs in with an API key (`login_ex` in middlewared/plugins/auth.py). TrueNAS allows 20 attempts per
 * minute and address, counts them per method, and answers the rest with EBUSY. It gives the same
 * AUTH_ERR for a wrong user, a wrong key and a revoked key, on purpose.
 */
export async function login(
  call: Call,
  machine: string,
  username: string,
  key: string,
): Promise<void> {
  let answer: { response_type: string };
  try {
    answer = await call("auth.login_ex", [
      {
        mechanism: "API_KEY_PLAIN",
        username,
        api_key: key,
        login_options: { user_info: false },
      },
    ]);
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    if (error.errname === "EBUSY") {
      throw new LoginRefused(
        `${machine} takes no more logins for now, because there were too many. The next try is in 15 minutes.`,
      );
    }
    if (error.errname === "EOPNOTSUPP") {
      throw new LoginRefused(
        `The security settings of ${machine} forbid API keys. Lower the login security level on the TrueNAS page.`,
      );
    }
    throw error;
  }
  switch (answer.response_type) {
    case "SUCCESS":
      return;
    case "EXPIRED":
      throw new LoginRefused(
        `The API key for ${machine} has expired or was revoked. Create a new one for the user "${username}" on the TrueNAS page.`,
      );
    case "REDIRECT":
      throw new LoginRefused(
        `${machine} is only a standby right now. Put the address of the active TrueNAS in the machine list.`,
      );
    default:
      throw new LoginRefused(
        `${machine} refused the API key. Check that it belongs to the user "${username}" and wasn't revoked.`,
      );
  }
}

/** The session is no longer valid. TrueNAS ends each one after 30 days (middlewared/utils/auth.py). */
export function sessionEnded(error: unknown): boolean {
  return (
    error instanceof RpcError &&
    (error.errname === "ENOTAUTHENTICATED" ||
      error.message.includes("Session is expired"))
  );
}
