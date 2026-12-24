import { object, optional, text, whole } from "../shape.ts";
import { MachineProblem } from "./types.ts";

export type Instance = {
  name: string;
  description?: string;
  type: string;
  status: string;
  architecture?: string;
  ephemeral?: boolean;
  stateful?: boolean;
  profiles: string[];
  config: Record<string, string>;
  devices: Record<string, Record<string, string>>;
  /** With what comes from its profiles. */
  expanded_devices?: Record<string, Record<string, string>>;
};

const parseError = object({
  error: text(5000),
  error_code: optional(whole()),
});

export class IncusError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

/** Talks to Incus over its socket on this machine. https://linuxcontainers.org/incus/docs/main/rest-api/ */
export class Incus {
  constructor(private readonly socket: string) {}

  /** Undefined when Incus says that there is no such thing. */
  async find<T>(path: string, timeoutMs?: number): Promise<T | undefined> {
    try {
      return (await this.ask("GET", path, undefined, timeoutMs)) as T;
    } catch (error) {
      if (error instanceof IncusError && error.code === 404) return undefined;
      throw error;
    }
  }

  /** Waits until it is done, when Incus does it in the background. */
  async change(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs = 60_000,
  ): Promise<void> {
    await this.ask(method, path, body, timeoutMs);
  }

  /** Begins something that goes on until somebody ends it, and answers with what it takes to join in. */
  async open<T>(path: string, body: unknown): Promise<T> {
    return (await this.send("POST", path, body, 20_000)).metadata as T;
  }

  private async ask(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 60_000,
  ): Promise<unknown> {
    const end = performance.now() + timeoutMs;
    const reply = await this.send(method, path, body, timeoutMs);
    if (reply.type !== "async" || !reply.operation) return reply.metadata;
    const { id } = reply.metadata as { id: string };
    for (;;) {
      const seconds = Math.ceil((end - performance.now()) / 1000);
      if (seconds <= 0) throw new IncusError("Incus took too long.", 408);
      const { metadata } = await this.send(
        "GET",
        `/1.0/operations/${id}/wait?timeout=${Math.min(seconds, 30)}`,
        undefined,
        40_000,
      );
      const { status_code: code, err } = metadata as {
        status_code: number;
        err?: string;
      };
      // Below 200, it still runs.
      if (code === 200) return undefined;
      if (code >= 400)
        throw new IncusError(
          err || "Incus couldn't do that, and gave no reason.",
          code,
        );
    }
  }

  private async send(
    method: string,
    path: string,
    body: unknown,
    timeoutMs: number,
  ) {
    let response: Response;
    try {
      response = await fetch(`http://incus${path}`, {
        method,
        unix: this.socket,
        signal: AbortSignal.timeout(timeoutMs),
        ...(body !== undefined && {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      });
    } catch (error) {
      console.error("Couldn't talk to Incus:", error);
      throw new MachineProblem(
        "Incus, which runs the VMs, doesn't answer on this machine.",
      );
    }
    const reply = (await response.json()) as {
      type: "sync" | "async" | "error";
      operation?: string;
      metadata?: unknown;
    };
    if (reply.type === "error") {
      const { error, error_code: code } = parseError(reply);
      throw new IncusError(error, code ?? response.status);
    }
    return reply;
  }
}
