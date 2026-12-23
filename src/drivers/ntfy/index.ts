import type { Database } from "bun:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  Problem,
  type Report,
  type TopicEvent,
  type TopicsDriver,
} from "../../core/drivers.ts";
import { databaseProblem } from "../../core/database.ts";
import { logError } from "../../core/log.ts";
import { certificateProblem } from "../certificates.ts";
import { type NtfyMessage, translate } from "./messages.ts";
import { Received } from "./received.ts";

export type NtfyOptions = {
  url: string;
  token: string;
  database: Database;
  /** Runs in the transaction that marks the event as received, so that a crash loses nothing. */
  deliver: (event: TopicEvent) => void;
  /** Only tests change it. */
  lookAgainMs?: number;
};

/** ntfy sends a sign of life every 45 seconds unless its owner changed that. */
const silenceMs = 150_000;
const longestWaitMs = 60_000;
/** Somebody who allows a topic in ntfy doesn't tell the den. */
const lookAgainMs = 2 * 60_000;
const patienceMs = 10_000;

const unreachable = "ntfy doesn't answer.";
const whenUnreachable = "Check that ntfy runs and that NTFY_URL is right.";

/**
 * Follows all topics through one connection and catches up after every interruption. ntfy refuses the
 * whole connection when one topic isn't allowed, so that one is left out until ntfy allows it.
 */
export function ntfyDriver(options: NtfyOptions): TopicsDriver {
  const { url, token, database } = options;
  const received = new Received(database);
  const address = url.replace(/\/+$/, "");
  let wanted: string[] | undefined;
  /** Each with the time since when ntfy has refused it. */
  const refused = new Map<string, string>();
  /** Aborts when the connection has to be made anew. */
  let changed = new AbortController();
  let report: Report = () => {};

  const ask = (path: string, init: RequestInit = {}) =>
    fetch(`${address}/${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
    });

  /** Whether the token can read a topic. Throws a `Problem` when ntfy says something else. */
  async function canRead(topic: string, signal?: AbortSignal) {
    if (!topicName.test(topic)) throw badName(topic);
    const response = await ask(`${encodeURIComponent(topic)}/auth`, {
      signal: soon(signal),
    });
    if (response.ok) {
      const answer = await response.json().catch(() => undefined);
      if (Object(answer).success === true) return true;
      throw new Problem(notNtfy);
    }
    await response.body?.cancel();
    if (response.status === 403) return false;
    if (response.status === 404) {
      throw new Problem(
        `ntfy needs the name ${topic} for itself. Choose another one.`,
        400,
      );
    }
    throw refusal(response.status);
  }

  /** Finds out which topics ntfy refuses. Resolves to whether they are others than before. */
  async function sortOut(
    topics: string[],
    signal: AbortSignal,
  ): Promise<boolean> {
    let hasChanged = false;
    for (const topic of topics) {
      const isAllowed = await canRead(topic, signal).catch((error) => {
        if (error instanceof Problem && error.status === 400) return false;
        throw error;
      });
      if (isAllowed === !refused.has(topic)) continue;
      hasChanged = true;
      if (isAllowed) refused.delete(topic);
      else {
        // Before the others move on, because their messages would hide how far this one was.
        received.leaveBehind(topic);
        refused.set(topic, new Date().toISOString());
      }
    }
    if (hasChanged) tellRefused();
    return hasChanged;
  }

  const tellRefused = () =>
    report({
      alerts: [...refused].map(([topic, since]) => ({
        ...{ id: `ntfy:${topic}`, source: "ntfy", level: "warning", since },
        title: `SnakeDen can't read the topic ${topic} in ntfy`,
        text: "Let the user of NTFY_TOKEN read this topic, or stop following it in Settings.",
      })),
    });

  /** Resolves when ntfy ends the connection, or when a topic has become readable. */
  async function follow(all: string[], signal: AbortSignal): Promise<void> {
    const topics = all.filter((topic) => !refused.has(topic));
    if (topics.length === 0) {
      // There is nothing to listen to, but whether ntfy and the token are fine is still worth knowing.
      const response = await ask("v1/health", { signal: soon(signal) });
      await response.body?.cancel();
      if (!response.ok) throw refusal(response.status);
      report({ connection: { state: "connected" } });
      await sleep(options.lookAgainMs ?? lookAgainMs, undefined, { signal });
      return;
    }
    // Looks at the others while this connection goes on.
    const isBack = new AbortController();
    const missing = all.filter((topic) => refused.has(topic));
    const look = setInterval(() => {
      for (const topic of missing) {
        canRead(topic, signal).then(
          (isAllowed) => isAllowed && isBack.abort(),
          () => {},
        );
      }
    }, options.lookAgainMs ?? lookAgainMs);
    const silence = new AbortController();
    const timer = setTimeout(
      () => silence.abort(new Problem(unreachable)),
      silenceMs,
    );
    try {
      const path = topics.map(encodeURIComponent).join(",");
      const response = await ask(
        `${path}/json?since=${received.sinceFor(topics)}`,
        { signal: AbortSignal.any([signal, silence.signal, isBack.signal]) },
      );
      if (response.status === 403) throw new Forbidden();
      if (!response.ok || !response.body) throw refusal(response.status);
      // That is what ntfy answers when a name can't be a topic. Then it has to be found.
      if (response.headers.get("content-type")?.includes("html")) {
        await response.body.cancel();
        throw new Forbidden();
      }

      for await (const line of lines(response.body)) {
        timer.refresh();
        const message = JSON.parse(line) as NtfyMessage;
        if (message.event === "open") {
          received.follow(topics, message.time, all);
          report({ connection: { state: "connected" } });
          continue;
        }
        // ntfy sends the first sign of life after everything that waited.
        if (message.event === "keepalive") received.caughtUp(topics);
        // Any report counts as an answer, so the age on screen stays right.
        report({});
        const event = translate(message);
        if (event) receive(message, event);
      }
    } catch (error) {
      if (isBack.signal.aborted && !signal.aborted) return;
      throw error;
    } finally {
      clearTimeout(timer);
      clearInterval(look);
    }
  }

  function receive(message: NtfyMessage, event: TopicEvent): void {
    try {
      database.transaction(() => {
        if (!received.accept(message)) return;
        if (event.kind === "message" && received.isOld(message)) {
          event.old = true;
        }
        options.deliver(event);
      })();
    } catch (error) {
      if (cantSaveNow(error)) {
        // Ending the connection makes ntfy send the message again.
        throw new Problem(
          databaseProblem(error) ??
            "SnakeDen can't save messages. Check the disk of its machine.",
          500,
          { cause: error },
        );
      }
      logError(`Couldn't take in the message ${message.id} from ntfy`, error);
      // Without this, a message that always fails would come back with every connection.
      received.accept(message);
    }
  }

  /** For a request that somebody waits for in the app. */
  async function answer<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      const words = wordsFor(error);
      if (words === unreachable) {
        throw new Problem(`${unreachable} ${whenUnreachable}`);
      }
      throw error instanceof Problem ? error : new Problem(words);
    }
  }

  return {
    id: "ntfy",
    name: "Messages",
    address,
    follow(topics) {
      wanted = topics;
      const gone = [...refused.keys()].filter((one) => !topics.includes(one));
      for (const topic of gone) refused.delete(topic);
      if (gone.length > 0) tellRefused();
      changed.abort();
    },
    refused: () => [...refused.keys()],
    checkTopic: (topic) =>
      answer(async () => {
        if (await canRead(topic)) return;
        throw new Problem(
          `SnakeDen can't read ${topic}. Let the user of NTFY_TOKEN read this topic in ntfy, and try again.`,
          409,
        );
      }),
    sendTest: (topic) =>
      answer(async () => {
        const response = await ask(encodeURIComponent(topic), {
          ...{ method: "POST", signal: soon() },
          headers: { Title: "Test message" },
          body: `Messages on ${topic} reach SnakeDen.`,
        });
        await response.body?.cancel();
        if (response.status === 403) return false;
        if (!response.ok) throw refusal(response.status);
        return true;
      }),
    async run(send, stop) {
      report = send;
      let failures = 0;
      let isSorted = false;
      while (!stop.aborted) {
        changed = new AbortController();
        const signal = AbortSignal.any([stop, changed.signal]);
        if (!wanted) {
          await untilAborted(signal);
          continue;
        }
        const topics = wanted;
        const startedAt = Date.now();
        try {
          // The usual case needs no more than one request.
          if (refused.size > 0 && !isSorted) await sortOut(topics, signal);
          isSorted = false;
          await follow(topics, signal);
          // Restarts of ntfy and proxies end a healthy connection. That alone isn't a problem.
        } catch (error) {
          if (stop.aborted) return;
          if (changed.signal.aborted) {
            failures = 0;
            continue;
          }
          let cause = error;
          if (error instanceof Forbidden) {
            cause = await sortOut(topics, signal).then(
              (hasChanged) => (hasChanged ? undefined : refusal(403)),
              (error: unknown) => error,
            );
            // Now without the ones that aren't allowed.
            isSorted = !cause;
            if (!cause || changed.signal.aborted) continue;
          }
          if (stop.aborted) return;
          if (!(cause instanceof Problem) && failures === 0) {
            logError("The connection to ntfy failed", cause);
          }
          const problem = wordsFor(cause);
          report({
            connection: {
              ...{ state: "failed", problem },
              ...(problem === unreachable && { advice: whenUnreachable }),
            },
          });
        }
        if (changed.signal.aborted) continue;
        if (Date.now() - startedAt > longestWaitMs) failures = 0;
        const wait = Math.min(1000 * 2 ** failures, longestWaitMs);
        failures += 1;
        await sleep(wait * (0.75 + Math.random() / 2), undefined, {
          signal,
        }).catch(() => {});
      }
    },
  };
}

/** ntfy refuses at least one of the topics, and doesn't say which. */
class Forbidden extends Error {}

const untilAborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

/** Doesn't wait forever for something that ntfy answers at once. */
const soon = (signal?: AbortSignal) =>
  AbortSignal.any([
    ...(signal ? [signal] : []),
    AbortSignal.timeout(patienceMs),
  ]);

const wordsFor = (error: unknown): string =>
  error instanceof Problem
    ? error.message
    : (databaseProblem(error) ??
      certificateProblem("ntfy", (error as { code?: unknown }).code) ??
      unreachable);

const notNtfy =
  "Something else than ntfy answers at NTFY_URL. Check the address, and that no login page is in front of it.";

/** As ntfy checks it. */
const topicName = /^[-_A-Za-z0-9]{1,64}$/;

const badName = (topic: string) =>
  new Problem(
    `ntfy can't have a topic called ${topic}. Use letters, numbers, - and _.`,
    400,
  );

/** Whether the database itself had a problem, so that the same message can work later. */
function cantSaveNow(error: unknown): boolean {
  const { code } = error as { code?: unknown };
  return (
    typeof code === "string" &&
    /^SQLITE_(FULL|BUSY|LOCKED|IOERR|NOMEM|CANTOPEN|READONLY)/.test(code)
  );
}

async function* lines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of body) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop() ?? "";
    for (const part of parts) if (part.trim() !== "") yield part;
  }
}

function refusal(status: number): Problem {
  if (status === 401 || status === 403) {
    return new Problem("ntfy refuses NTFY_TOKEN. Make a new token in ntfy.");
  }
  if (status >= 502 && status <= 504) {
    // That is what a reverse proxy says when nothing answers behind it.
    return new Problem(unreachable);
  }
  if (status === 429) {
    return new Problem(
      "ntfy gets too many requests from this address. Raise its limits.",
    );
  }
  return new Problem(
    `ntfy answered with error ${status}. Check NTFY_URL and the log of ntfy.`,
  );
}
