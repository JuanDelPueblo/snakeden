import type { DenState } from "../core/types.ts";

/** Exit codes, as docs/command-line.md lists them. */
export const exits = {
  failed: 1,
  wrongCommand: 2,
  noAnswer: 3,
  notAllowed: 4,
} as const;

/** Something that a person can solve. The message is a whole sentence. */
export class CommandProblem extends Error {
  override name = "CommandProblem";
  constructor(
    message: string,
    readonly exitCode: number = exits.failed,
  ) {
    super(message);
  }
}

export type DenEvent = { event: string; data: string };

const timing = {
  /** For a den that says nothing at all. */
  answerMs: 15_000,
  /** Nobody should leave the main den for a slow moment. */
  healthMs: 5000,
  /** Some answers come from a machine that has to ask Git first. */
  replyMs: 130_000,
  /** The den says something every 20 seconds. */
  silenceMs: 60_000,
};

/** Talks to a den with the key of this computer. */
export class DenClient {
  constructor(
    /** For example "https://den.example.com". */
    readonly address: string,
    private readonly key: string,
  ) {}

  /** Whether a den answers there at all, without waiting for long. */
  async answers(): Promise<boolean> {
    return await fetch(`${this.address}/api/health`, {
      redirect: "manual",
      signal: AbortSignal.timeout(timing.healthMs),
    }).then(
      async (response) =>
        Object(await response.json().catch(() => undefined)).ok === true,
      () => false,
    );
  }

  get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    const search = new URLSearchParams(query).toString();
    return this.ask<T>(search ? `${path}?${search}` : path, {});
  }

  post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.ask<T>(path, { method: "POST", body: JSON.stringify(body) });
  }

  /** The events of a stream, until it ends or `signal` aborts. Throws when the line is lost. */
  async *events(path: string, signal: AbortSignal): AsyncGenerator<DenEvent> {
    const silence = new AbortController();
    let timer: Timer | undefined;
    const heard = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => silence.abort(), ms);
    };
    const either = AbortSignal.any([signal, silence.signal]);
    try {
      heard(timing.answerMs);
      const response = await this.fetch(path, { signal: either });
      yield { event: "open", data: "" };
      const decoder = new TextDecoder();
      let rest = "";
      for await (const part of response.body!) {
        heard(timing.silenceMs);
        const events = (rest + decoder.decode(part, { stream: true })).split(
          "\n\n",
        );
        rest = events.pop()!;
        for (const text of events) {
          const event = /^event: (.*)$/m.exec(text)?.[1] ?? "message";
          yield { event, data: /^data: (.*)$/m.exec(text)?.[1] ?? "" };
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      throw error instanceof CommandProblem ? error : this.silent();
    } finally {
      clearTimeout(timer);
      silence.abort();
    }
  }

  /** Calls `look` with the state of the den each time that it changes, until that has an answer. */
  async watch<T>(
    look: (state: DenState) => T | undefined,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<T | undefined> {
    const leaving = new AbortController();
    const either = AbortSignal.any([leaving.signal, signal]);
    let state = {} as DenState;
    try {
      for await (const { event, data } of this.events("/api/events", either)) {
        if (event !== "state") continue;
        // Only what has changed arrives. How busy the machines are stays as it was at first.
        state = { ...state, ...(JSON.parse(data) as Partial<DenState>) };
        const found = look(state);
        if (found !== undefined) return found;
      }
    } finally {
      leaving.abort();
    }
    return undefined;
  }

  silent(): CommandProblem {
    return new CommandProblem(
      `${this.address} doesn't answer. Check the connection, and try again. On a machine itself, "sudo snakeden" works without the den.`,
      exits.noAnswer,
    );
  }

  private async ask<T>(path: string, options: RequestInit): Promise<T> {
    const signal = AbortSignal.timeout(timing.replyMs);
    const response = await this.fetch(path, { ...options, signal });
    if (response.status === 204) return undefined as T;
    try {
      return (await response.json()) as T;
    } catch {
      throw this.silent();
    }
  }

  /** Answers only when the den has said yes. */
  private async fetch(path: string, options: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(this.address + path, {
        ...options,
        // The key must not go anywhere else.
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${this.key}`,
          "Content-Type": "application/json",
          // The den changes nothing for a request that says it comes from somewhere else.
          Origin: this.address,
        },
      });
    } catch (error) {
      const { message = "" } = error as Error;
      if (/certificate|TLS|SSL/i.test(message)) {
        throw new CommandProblem(
          `This computer doesn't trust the certificate of ${this.address} (${message}).`,
          exits.noAnswer,
        );
      }
      throw this.silent();
    }
    if (response.ok) return response;
    const reply = (await response.json().catch(() => undefined)) as
      { problem?: string } | undefined;
    const { status } = response;
    if (!reply?.problem) {
      // Something that stands before the den has answered.
      if (status >= 500) throw this.silent();
      throw new CommandProblem(
        `What answers at ${this.address} isn't SnakeDen, or something before it wants a login of its own (${status}).`,
      );
    }
    if (status === 401) {
      throw new CommandProblem(
        `This computer can't use ${this.address} anymore. Run "snakeden login ${this.address}".`,
        exits.notAllowed,
      );
    }
    throw new CommandProblem(
      reply.problem,
      status === 403 ? exits.notAllowed : exits.failed,
    );
  }
}
