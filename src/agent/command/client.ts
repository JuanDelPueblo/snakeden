import { existsSync } from "node:fs";
import type { AppUsage } from "../apps/types.ts";
import type { ListedBackups } from "../backup-shapes.ts";
import { type LocalState, socketIn } from "../local.ts";
import type { ChangedFile, Job, LogLine, Request } from "../protocol.ts";
import { AgentProblem } from "../system.ts";

const notThere =
  'SnakeDen\'s program isn\'t running on this machine. Start it with "systemctl start snakeden-agent". Until then, "snakeden compose" works.';

/** Talks to the service on the same machine. */
export class Client {
  constructor(private readonly runtimeFolder: string) {}

  /** Undefined when the service isn't running. */
  async state(): Promise<LocalState | undefined> {
    if (!existsSync(socketIn(this.runtimeFolder))) return undefined;
    return await this.get<LocalState>("/state");
  }

  async requireState(): Promise<LocalState> {
    const state = await this.state();
    if (!state) throw new AgentProblem(notThere);
    return state;
  }

  changes(): Promise<ChangedFile[]> {
    return this.get("/changes");
  }

  usage(): Promise<Record<string, AppUsage>> {
    return this.get("/usage");
  }

  /** The backups of an app, as each target lists them. */
  backups(app: string): Promise<ListedBackups> {
    return this.get(`/backups?${new URLSearchParams({ app })}`);
  }

  /** Calls `tell` each time the job has changed, and answers with how it ended. */
  async request(
    request: Request,
    tell: (job: Job) => void = () => {},
  ): Promise<Job> {
    let last: Job | undefined;
    const body = JSON.stringify(request);
    await this.read("/request", { method: "POST", body }, (line) => {
      last = JSON.parse(line) as Job;
      tell(last);
    });
    if (!last || last.status === "running") {
      throw new AgentProblem(
        'SnakeDen\'s program stopped in the middle of this. When it runs again, it finishes the change or takes it back. "snakeden status" shows how it went.',
      );
    }
    return last;
  }

  async logs(
    query: Record<string, string>,
    tell: (line: LogLine) => void,
  ): Promise<void> {
    await this.read(`/logs?${new URLSearchParams(query)}`, {}, (line) =>
      tell(JSON.parse(line) as LogLine),
    );
  }

  private async get<T>(path: string): Promise<T> {
    const response = await this.fetch(path, {});
    return (await response.json()) as T;
  }

  private async read(
    path: string,
    options: RequestInit,
    onLine: (line: string) => void,
  ): Promise<void> {
    const response = await this.fetch(path, options);
    if (!response.body) return;
    const decoder = new TextDecoder();
    let rest = "";
    try {
      for await (const part of response.body) {
        const lines = (rest + decoder.decode(part, { stream: true })).split(
          "\n",
        );
        rest = lines.pop()!;
        for (const line of lines) if (line) onLine(line);
      }
    } catch (error) {
      // The service has ended. Whoever asked sees that the last line is missing.
      if (error instanceof AgentProblem) throw error;
    }
  }

  private async fetch(path: string, options: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`http://localhost${path}`, {
        ...options,
        unix: socketIn(this.runtimeFolder),
        // An update can take an hour without a word.
        timeout: false,
      } as RequestInit);
    } catch {
      throw new AgentProblem(notThere);
    }
    if (response.ok) return response;
    const { problem } = (await response.json()) as { problem: string };
    throw new AgentProblem(problem);
  }
}
