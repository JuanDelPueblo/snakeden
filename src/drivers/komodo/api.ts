import { KomodoClient, MoghAuth, type RequestError } from "komodo_client";
import { Problem } from "../../core/drivers.ts";
import { certificateProblem } from "../certificates.ts";

export type Client = ReturnType<typeof KomodoClient>;

/** Reads and writes answer from memory or after one question to a machine. */
const requestTimeout = 30_000;

/**
 * Komodo's client, except that a request ends for good after a while. The client waits forever, and a
 * change that still waits in a broken connection would reach Komodo when the network is back, long
 * after the den has called it lost.
 */
export function connect(url: string, key: string, secret: string): Client {
  const client = KomodoClient(url, {
    type: "api-key",
    params: { key, secret },
  });
  const send = (path: string, method: "GET" | "POST", params?: unknown) =>
    MoghAuth.fetchJson(`${url.replace(/\/+$/, "")}/${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Api-Key": key,
        "X-Api-Secret": secret,
      },
      body: params === undefined ? undefined : JSON.stringify(params),
      signal: AbortSignal.timeout(requestTimeout),
    });
  const request = (path: string) => (type: string, params: unknown) =>
    send(`${path}/${type}`, "POST", params);
  return {
    ...client,
    getUser: () => send("user", "GET") as ReturnType<Client["getUser"]>,
    read: request("read") as Client["read"],
    write: request("write") as Client["write"],
    execute: request("execute") as Client["execute"],
  };
}

export function checkVersion(version: string) {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major < 2 || (major === 2 && minor < 3)) {
    throw new Problem(
      `Komodo ${version} is too old for SnakeDen. Update it to 2.3 or later.`,
    );
  }
}

/** Komodo's client rejects with an object that isn't an `Error`. */
function requestError(error: unknown): Partial<RequestError> {
  return typeof error === "object" && error !== null ? error : {};
}

export function statusOf(error: unknown): number | undefined {
  return requestError(error).status;
}

/** Whether Komodo may answer the same request a little later. The client uses 1 for "no answer". */
export function isPassing(error: unknown): boolean {
  const { status, server } = requestError(error);
  return (
    status === 1 ||
    // The answer was cut off, or something in front of Komodo sent a page of its own.
    status === 200 ||
    // Traefik says this for a Komodo that restarts.
    (status === 404 && !server) ||
    // Komodo 2.4 says this while it can't reach the machine.
    status === 409 ||
    status === 408 ||
    status === 429 ||
    (status !== undefined && status >= 500)
  );
}

/** Whether no answer came although the request may have arrived, so nobody knows what it did. */
export function isLost(error: unknown): boolean {
  const { status, server, error: cause } = requestError(error);
  const { code = "" } = (cause ?? {}) as { code?: string };
  const isRefused = status === 404 || /refused/i.test(code);
  return isPassing(error) && !server && !isRefused;
}

/** Whether Docker itself answered that it doesn't have this. Komodo calls that a failure of its own. */
export function isMissing(error: unknown): boolean {
  const said = JSON.stringify(requestError(error).result ?? "");
  return /no such (container|image|volume)|status code 404/i.test(said);
}

/** Komodo blocks an address for a while after a few wrong keys, so these need a long pause. */
export function isRefusal(error: unknown): boolean {
  return [401, 403, 429].includes(statusOf(error) ?? 0);
}

/** Says why the den can't read from Komodo at all. */
export function connectionProblem(error: unknown): string {
  if (error instanceof Problem) return error.message;
  const { status, server, result, error: cause } = requestError(error);
  switch (status) {
    case undefined:
      return "Komodo gave an answer that SnakeDen doesn't understand. Check for an update of SnakeDen.";
    case 401:
    case 403:
      // Only Komodo's own answer says something about the key.
      if (!server) {
        return "Something in front of Komodo asks for a login. Set KOMODO_URL to an address that leads straight to Komodo.";
      }
      return "Komodo doesn't accept the key. Create a new API key in Komodo and put it in KOMODO_KEY and KOMODO_SECRET.";
    case 404:
      return "There is no Komodo 2.3 or later at this address. Check KOMODO_URL.";
    case 429:
      return "Komodo blocks logins for a moment after too many wrong keys. Check KOMODO_KEY and KOMODO_SECRET.";
    default:
      if (server) {
        return `Komodo has a problem of its own. It says: ${plainText(result?.error ?? "")}`;
      }
      return (
        certificateProblem("Komodo", (cause as { code?: unknown })?.code) ??
        "Komodo doesn't answer. Check that it's running and that KOMODO_URL is right."
      );
  }
}

/**
 * A problem that repeats what Komodo or a program behind it wrote. That can hold anything, for example every
 * password of an app when Komodo 2.3 can't fill one in.
 */
export class QuotedProblem extends Problem {}

/**
 * Says why Komodo refused one request. `failure` is a sentence about what was tried, for a place that
 * doesn't name it.
 */
export function requestProblem(error: unknown, failure = ""): Problem {
  if (error instanceof Problem) return error;
  const { status, result, server } = requestError(error);
  const own = !server
    ? "Komodo doesn't answer. Check that it's running."
    : status === 401 || status === 403
      ? "The API key isn't allowed to do this. Give its user more rights in Komodo."
      : undefined;
  const reason = own ?? plainText(result?.error ?? "");
  const Kind = own ? Problem : QuotedProblem;
  return new Kind(`${failure} ${reason}`.trim(), 502, { cause: error });
}

/** Komodo writes its own messages as HTML, and programs colour theirs for a terminal. */
export function plainText(text: string): string {
  return Bun.stripANSI(text).replace(/<\/?span[^>]*>/g, "");
}
