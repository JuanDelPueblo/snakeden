import type { Database } from "bun:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  Problem,
  type Report,
  type TopicEvent,
  type TopicsDriver,
} from "../../core/drivers.ts";
import { aboutTokenEnd } from "../../config/token-end.ts";
import { databaseProblem } from "../../core/database.ts";
import type { Alert } from "../../core/types.ts";
import { logError } from "../../core/log.ts";
import { certificateProblem } from "../certificates.ts";
import { ntfyDetails, purpose, withoutLogin } from "./connection.ts";
import { type NtfyMessage, translate } from "./messages.ts";
import { Received } from "./received.ts";

export type NtfyOptions = {
  url: string;
  token: string;
  database: Database;
  /** Runs in the transaction that marks the event as received, so that a crash loses nothing. */
  deliver: (event: TopicEvent) => void;
  /** Only tests change these. */
  lookAgainMs?: number;
  pause?: (ms: number, signal: AbortSignal) => Promise<unknown>;
};

/** ntfy sends a sign of life every 45 seconds unless its owner changed that. */
const silenceMs = 150_000;
const longestWaitMs = 60_000;
/** Somebody who allows a topic in ntfy doesn't tell the den. */
const lookAgainMs = 2 * 60_000;
/** So many of the refused topics each time, because ntfy counts requests. */
const mostLooks = 3;
const patienceMs = 10_000;

/** Twice a day is enough to see that somebody has given it another end. */
const tokenInterval = 12 * 60 * 60_000;
const newTokenTodo =
  "Then open ntfy under Notifications in Settings to replace it.";

const unreachable = "ntfy doesn't answer.";
const whenUnreachable = "Check that ntfy runs and that NTFY_URL is right.";

/**
 * Follows all topics through one connection and catches up after every interruption. ntfy refuses the
 * whole connection when one topic isn't allowed, so that one is left out until ntfy allows it.
 */
export function ntfyDriver(options: NtfyOptions): TopicsDriver {
  const { url, token, database } = options;
  const pause =
    options.pause ??
    ((ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }));
  const received = new Received(database);
  const base = url.replace(/\/+$/, "");
  let wanted: string[] | undefined;
  const refused = new Map<string, Refusal>();
  /** What a search has found to be fine. It goes on from there when ntfy wants a pause. */
  const cleared = new Set<string>();
  /** Aborts when the connection has to be made anew. */
  let changed = new AbortController();
  let report: Report = () => {};
  let isConnected = false;
  let hasConnected = false;
  /** The title of the alert about the token that the den has. */
  let toldAbout: string | undefined;
  /** When the account in ntfy was last asked for the end of the token. */
  let askedAt = -Infinity;
  let tokenEnd: string | undefined;
  const tokens = () =>
    tokenEnd ? { tokens: [{ name: "NTFY_TOKEN", endsAt: tokenEnd }] } : {};
  const details = ntfyDetails({
    ...{ url, token, words: { silent: unreachable, refusal } },
    topics: () => (wanted ?? []).filter((topic) => !refused.has(topic)),
    onTokenEnd(endsAt) {
      if (endsAt === tokenEnd) return;
      tokenEnd = endsAt;
      if (isConnected) tellConnected();
    },
  });

  const ask = (path: string, init: RequestInit = {}) =>
    fetch(`${base}/${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
    });

  /** Why ntfy doesn't let the den follow these together, or undefined when it does. */
  async function whyNot(
    topics: string[],
    signal?: AbortSignal,
  ): Promise<Reason | undefined> {
    const path = topics.map(encodeURIComponent).join(",");
    const response = await ask(`${path}/auth`, { signal: soon(signal) });
    if (response.ok) {
      const answer = await response.json().catch(() => undefined);
      if (Object(answer).success === true) return undefined;
      throw new Problem(notNtfy);
    }
    await response.body?.cancel();
    if (response.status === 403) return "access";
    // ntfy keeps some names for itself, but another program can answer like this too.
    if (response.status === 400 || response.status === 404) {
      if (await isNtfy(signal)) return "name";
      throw new Problem(notNtfy);
    }
    throw refusal(response.status);
  }

  async function isNtfy(signal?: AbortSignal): Promise<boolean> {
    const response = await ask("v1/health", { signal: soon(signal) });
    if (!response.ok) throw refusal(response.status);
    const answer = await response.json().catch(() => undefined);
    return typeof Object(answer).healthy === "boolean";
  }

  function refuse(topic: string, reason: Reason): void {
    // Before the others move on, because their messages would hide how far this one was.
    received.leaveBehind(topic);
    refused.set(topic, { reason, since: new Date().toISOString() });
  }

  /**
   * Finds the refused ones among these by halves, because ntfy allows only few requests. With `isBad`,
   * somebody has asked about them already.
   */
  async function search(
    topics: string[],
    signal: AbortSignal,
    isBad: boolean,
  ): Promise<void> {
    const [first, ...others] = topics;
    if (!first) return;
    if (!isBad || others.length === 0) {
      const reason = await whyNot(topics, signal);
      if (!reason) return topics.forEach((topic) => cleared.add(topic));
      if (others.length === 0) return refuse(first, reason);
    }
    const middle = Math.ceil(topics.length / 2);
    const before = refused.size;
    await search(topics.slice(0, middle), signal, false);
    // Without one in the first half, it has to be in the second.
    await search(topics.slice(middle), signal, refused.size === before);
  }

  /** In the time before the token ends, somebody has to make a new one. */
  function tokenAlerts(): Alert[] {
    return (tokens().tokens ?? []).flatMap((one) => {
      const about = { service: "ntfy" };
      const found = aboutTokenEnd(one, newTokenTodo, new Date(), about);
      return found
        ? { ...found, id: `ntfy/token/${one.name}`, source: "ntfy" }
        : [];
    });
  }
  const alerts = (): Alert[] => [
    ...tokenAlerts(),
    ...[...refused].map(([topic, { reason, since }]) => ({
      ...{ id: `ntfy:${topic}`, source: "ntfy", since },
      level: "warning" as const,
      ...(reason === "name"
        ? {
            title: `ntfy can't have a topic called ${topic}`,
            text: "Remove it in Settings.",
          }
        : {
            title: `SnakeDen can't read the topic ${topic} in ntfy`,
            text: "Let the user of NTFY_TOKEN read this topic, or remove it in Settings.",
          }),
    })),
  ];

  /** The alerts go with it, so that they are right again after each change. */
  function tellConnected(): void {
    isConnected = true;
    hasConnected = true;
    toldAbout = tokenAlerts()[0]?.title;
    report({
      connection: { state: "connected", ...tokens() },
      alerts: alerts(),
    });
  }

  /** The connection can last for months, and says nothing about the end of the token. */
  function lookAtToken(): void {
    if (!isConnected) return;
    if (performance.now() - askedAt > tokenInterval) {
      askedAt = performance.now();
      void details.read();
    }
    if (tokenAlerts()[0]?.title !== toldAbout) tellConnected();
  }

  /** Somebody may have allowed a topic in ntfy meanwhile. */
  async function lookAgain(signal: AbortSignal): Promise<void> {
    const some = [...refused]
      .filter(([, { reason }]) => reason === "access")
      .slice(0, mostLooks);
    for (const [topic, refusal] of some) {
      if (!(await whyNot([topic], signal))) {
        refused.delete(topic);
        changed.abort();
      } else if (refused.get(topic) === refusal) {
        // To the end, so that the next look takes others.
        refused.delete(topic);
        refused.set(topic, refusal);
      }
    }
  }

  /** Resolves when ntfy ends the connection. */
  async function follow(all: string[], signal: AbortSignal): Promise<void> {
    const topics = all.filter((topic) => !refused.has(topic));
    if (topics.length === 0) {
      // There is nothing to listen to, but whether ntfy and the token are fine is still worth knowing.
      if (!(await isNtfy(signal))) throw new Problem(notNtfy);
      tellConnected();
      void details.read();
      await sleep(options.lookAgainMs ?? lookAgainMs, undefined, { signal });
      return;
    }
    const silence = new AbortController();
    const timer = setTimeout(
      () => silence.abort(new Problem(unreachable)),
      silenceMs,
    );
    try {
      const path = topics.map(encodeURIComponent).join(",");
      const response = await ask(
        `${path}/json?since=${received.sinceFor(topics)}`,
        { signal: AbortSignal.any([signal, silence.signal]) },
      );
      if ([400, 403, 404].includes(response.status)) {
        await response.body?.cancel();
        throw new Forbidden();
      }
      if (!response.ok || !response.body) throw refusal(response.status);
      if (response.headers.get("content-type")?.includes("html")) {
        await response.body.cancel();
        throw new Problem(notNtfy);
      }

      for await (const line of lines(response.body)) {
        timer.refresh();
        const message = JSON.parse(line) as NtfyMessage;
        if (message.event === "open") {
          cleared.clear();
          received.follow(topics, message.time);
          tellConnected();
          // Only the account in ntfy says when the token ends.
          void details.read();
          continue;
        }
        // ntfy sends the first sign of life after everything that waited.
        if (message.event === "keepalive") received.caughtUp(topics);
        // Any report counts as an answer, so the age on screen stays right.
        report({});
        const event = translate(message);
        if (event) receive(message, event);
      }
    } finally {
      clearTimeout(timer);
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
      if (event.kind === "message" && !event.old) {
        report({ events: [{ text: `Message on ${event.topic}` }] });
      }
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
    name: "ntfy",
    ...{ purpose, details },
    address: withoutLogin(base),
    follow(topics) {
      wanted = topics;
      received.keepOnly(topics);
      for (const topic of [...refused.keys(), ...cleared]) {
        if (topics.includes(topic)) continue;
        refused.delete(topic);
        cleared.delete(topic);
      }
      for (const topic of topics) {
        if (!topicName.test(topic) && !refused.has(topic)) {
          refuse(topic, "name");
        }
      }
      changed.abort();
    },
    refused: () =>
      [...refused].map(([topic, { reason }]) => ({
        topic,
        problem:
          reason === "name"
            ? "ntfy can't have a topic with this name. Remove it."
            : "SnakeDen can't read this topic. Allow the user of its token to read it in ntfy.",
      })),
    checkTopic: (topic) =>
      answer(async () => {
        const reason = topicName.test(topic) ? await whyNot([topic]) : "name";
        if (!reason) return;
        throw reason === "access"
          ? new Problem(
              `SnakeDen can't read ${topic}. Let the user of NTFY_TOKEN read this topic in ntfy, and try again.`,
              409,
            )
          : new Problem(
              topicName.test(topic)
                ? `ntfy needs the name ${topic} for itself. Choose another one.`
                : "A topic can have up to 64 letters, numbers, - and _ in its name.",
              400,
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
      const looks = setInterval(
        // An ntfy that is away is no news here. The connection says so.
        () => {
          lookAtToken();
          void lookAgain(stop).catch(() => {});
        },
        options.lookAgainMs ?? lookAgainMs,
      );
      stop.addEventListener("abort", () => clearInterval(looks));
      let failures = 0;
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
          await follow(topics, signal);
          // Restarts of ntfy and proxies end a healthy connection. That alone isn't a problem.
        } catch (error) {
          let cause = error;
          if (error instanceof Forbidden && !signal.aborted) {
            const before = refused.size;
            const suspects = topics.filter(
              (topic) => !refused.has(topic) && !cleared.has(topic),
            );
            cause = await search(suspects, signal, true).then(
              () => undefined,
              (error: unknown) => error,
            );
            // Now without the ones that aren't allowed.
            if (!cause && refused.size > before) continue;
            if (!cause) {
              cleared.clear();
              cause = refusal(403);
            }
          }
          if (stop.aborted) return;
          if (changed.signal.aborted) {
            failures = 0;
            continue;
          }
          if (!(cause instanceof Problem) && failures === 0) {
            logError("The connection to ntfy failed", cause);
          }
          const problem = wordsFor(cause);
          isConnected = false;
          report({
            connection: {
              ...{ state: "failed", problem, ...tokens() },
              ...(problem === unreachable && { advice: whenUnreachable }),
            },
            // Before the first connection, nobody knows which topics are refused.
            ...(hasConnected && { alerts: alerts() }),
          });
          // ntfy gives back one request every few seconds.
          if (cause instanceof Problem && cause.status === 429) {
            failures = Math.max(failures, fullMinute);
          }
        }
        if (changed.signal.aborted) continue;
        if (Date.now() - startedAt > longestWaitMs) failures = 0;
        const wait = Math.min(1000 * 2 ** failures, longestWaitMs);
        failures += 1;
        await pause(wait * (0.75 + Math.random() / 2), signal).catch(() => {});
      }
    },
  };
}

/** Why a topic is left out: the token may not read it, or no topic can have this name. */
type Reason = "access" | "name";
type Refusal = { reason: Reason; since: string };

/** So many failures lead to the longest wait. */
const fullMinute = 6;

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
      429,
    );
  }
  return new Problem(
    `ntfy answered with error ${status}. Check NTFY_URL and the log of ntfy.`,
  );
}
