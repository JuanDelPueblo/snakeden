import { DockerError } from "./types.ts";

/** Docker 25 and later understand it. */
const version = "v1.44";
const timeoutMs = 30_000;

export type Query = Record<string, string | number | boolean | undefined>;

/** The HTTP API that Docker offers on a socket. */
export class EngineApi {
  private readonly socket: string;

  constructor(socket: string) {
    this.socket = socket;
  }

  /** Undefined when Docker doesn't know what the path names. */
  async get(path: string, query?: Query): Promise<unknown> {
    const response = await this.request("GET", path, { query });
    return response && (await response.json());
  }

  /** False when Docker doesn't know what the path names. */
  async change(
    method: "POST" | "DELETE",
    path: string,
    options: { query?: Query; body?: unknown; timeoutMs?: number } = {},
  ): Promise<boolean> {
    const response = await this.request(method, path, options);
    await response?.arrayBuffer();
    return response !== undefined;
  }

  /** An answer that goes on until Docker or `signal` ends it. */
  async open(
    path: string,
    query: Query,
    signal: AbortSignal,
  ): Promise<Response | undefined> {
    return await this.request("GET", path, { query, signal });
  }

  private async request(
    method: string,
    path: string,
    options: {
      query?: Query;
      body?: unknown;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<Response | undefined> {
    const query = Object.entries(options.query ?? {}).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, String(value)]],
    );
    const url = `http://docker/${version}${path}?${new URLSearchParams(query)}`;
    let response: Response;
    try {
      response = await fetch(url, {
        unix: this.socket,
        method,
        signal:
          options.signal ?? AbortSignal.timeout(options.timeoutMs ?? timeoutMs),
        // Bun ends a line without traffic after five minutes, but logs and events can be silent for days.
        ...(options.signal && { timeout: false }),
        ...(options.body !== undefined && {
          body: JSON.stringify(options.body),
          headers: { "content-type": "application/json" },
        }),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new DockerError("Docker doesn't answer on this machine.");
    }
    // 304: it's that way already.
    if (response.ok || response.status === 304) return response;
    const text = await response.text();
    if (response.status === 404) return undefined;
    let message = text;
    try {
      message = (JSON.parse(text) as { message: string }).message;
    } catch {
      // Not from Docker itself, so it stays as it is.
    }
    throw new DockerError(message, response.status);
  }
}
