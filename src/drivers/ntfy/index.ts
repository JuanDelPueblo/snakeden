import type { Database } from "bun:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Driver,
  Problem,
  type Report,
  type TopicEvent,
} from "../../core/drivers.ts";
import { databaseProblem } from "../../core/database.ts";
import type { Connection } from "../../core/types.ts";
import { logError } from "../../core/log.ts";
import { certificateProblem } from "../certificates.ts";
import { ntfyDetails, purpose } from "./connection.ts";
import { type NtfyMessage, translate } from "./messages.ts";
import { Received } from "./received.ts";

export type NtfyOptions = {
  url: string;
  token: string;
  topics: string[];
  database: Database;
  /** Runs in the transaction that marks the event as received, so that a crash loses nothing. */
  deliver: (event: TopicEvent) => void;
};

/** ntfy sends a sign of life every 45 seconds unless its owner changed that. */
const silenceMs = 150_000;
const longestWaitMs = 60_000;

const unreachable = "ntfy doesn't answer.";

/** Follows all topics through one connection and catches up after every interruption. */
export function ntfyDriver(options: NtfyOptions): Driver {
  const received = new Received(options.database);
  let tokenEnd: string | undefined;
  const tokens = () =>
    tokenEnd ? { tokens: [{ name: "NTFY_TOKEN", endsAt: tokenEnd }] } : {};
  const details = ntfyDetails({
    ...{ url: options.url, token: options.token },
    topics: () => options.topics,
    words: { silent: unreachable, refusal },
    onTokenEnd: (endsAt) => (tokenEnd = endsAt),
  });
  return {
    id: "ntfy",
    name: "ntfy",
    purpose,
    details,
    async run(report, signal) {
      let failures = 0;
      while (!signal.aborted) {
        const startedAt = Date.now();
        try {
          await follow(options, received, report, signal, async () => {
            // Only the account in ntfy says when the token ends.
            await details.read();
            return tokens();
          });
          // Restarts of ntfy and proxies end a healthy connection. That alone isn't a problem.
        } catch (error) {
          if (signal.aborted) return;
          if (!(error instanceof Problem) && failures === 0) {
            logError("The connection to ntfy failed", error);
          }
          const problem =
            error instanceof Problem
              ? error.message
              : (databaseProblem(error) ??
                certificateProblem(
                  "ntfy",
                  (error as { code?: unknown }).code,
                ) ??
                unreachable);
          report({
            connection: {
              ...{ state: "failed", problem, ...tokens() },
              ...(problem === unreachable && {
                advice: "Check that ntfy runs and that NTFY_URL is right.",
              }),
            },
          });
        }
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

/** Resolves when ntfy ends the connection. */
async function follow(
  { url, token, topics, database, deliver }: NtfyOptions,
  received: Received,
  report: Report,
  signal: AbortSignal,
  findTokens: () => Promise<Pick<Connection, "tokens">>,
): Promise<void> {
  let isOver = false;
  const silence = new AbortController();
  const timer = setTimeout(
    () => silence.abort(new Problem(unreachable)),
    silenceMs,
  );
  try {
    const path = topics.map(encodeURIComponent).join(",");
    const response = await fetch(
      `${url.replace(/\/+$/, "")}/${path}/json?since=${received.since()}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.any([signal, silence.signal]),
      },
    );
    if (!response.ok || !response.body) throw refusal(response.status);

    for await (const line of lines(response.body)) {
      timer.refresh();
      const message = JSON.parse(line) as NtfyMessage;
      if (message.event === "open") {
        received.follow(topics, message.time);
        report({ connection: { state: "connected" } });
        void findTokens().then((tokens) => {
          if (isOver || !tokens.tokens) return;
          report({ connection: { state: "connected", ...tokens } });
        });
        continue;
      }
      // Any report counts as an answer, so the age on screen stays right.
      report({});
      const event = translate(message);
      if (event) receive(message, event);
    }
  } finally {
    isOver = true;
    clearTimeout(timer);
  }

  function receive(message: NtfyMessage, event: TopicEvent): void {
    try {
      database.transaction(() => {
        if (!received.accept(message)) return;
        if (event.kind === "message" && received.isOld(message)) {
          event.old = true;
        }
        deliver(event);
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
}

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
    return new Problem(
      "ntfy refuses NTFY_TOKEN, or the token can't read every topic in NTFY_TOPICS.",
    );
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
