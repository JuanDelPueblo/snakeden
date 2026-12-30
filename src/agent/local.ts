import { randomUUID } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { LogOptions } from "./apps/types.ts";
import type { ChangedFiles } from "./changed-files.ts";
import { followApp, LogFeed } from "./log-feed.ts";
import type { MachineApps } from "./machine-apps.ts";
import type { MachineBackups } from "./machine-backups.ts";
import type { OwnMachine } from "./own-machine.ts";
import {
  type AppsState,
  type BackupsState,
  type Job,
  type OwnState,
  parseRequest,
  type RequestKind,
  type UsageReport,
} from "./protocol.ts";
import { isHandled, type Requests } from "./requests.ts";
import { ShapeError } from "./shape.ts";
import { AgentProblem } from "./system.ts";
import type { UsageReader } from "./usage.ts";

/** The command line on the machine talks to the service through this. */
export const socketIn = (runtimeFolder: string) =>
  join(runtimeFolder, "agent.sock");

/** What the command line may ask for. It gets the same checks and the same turn as the den. */
const allowed: RequestKind[] = [
  ...(["check-apps", "deploy", "app-action"] as const),
  ...(["undo-app", "remove-app", "run-job", "stop-job"] as const),
  ...(["apply-machine", "keep-machine", "control-vm"] as const),
  ...(["back-up", "stop-backup", "check-backups"] as const),
  ...(["test-restore", "restore-app", "restore-files"] as const),
  "restore-machine",
];

export type LocalState = {
  apps: AppsState;
  machine: OwnState;
  /** Missing until the first look. */
  backups?: BackupsState;
  jobs: Job[];
};

/** What an app that runs needs now. */
export type AppNeeds = Omit<UsageReport["apps"][number], "app">;

/**
 * Answers on a socket that only root can open. Whoever is root here can do all of this anyway, also
 * without the den.
 */
export function startLocalServer(
  runtimeFolder: string,
  {
    apps,
    own,
    backups,
    requests,
    changedFiles,
    usage,
  }: {
    apps: MachineApps;
    own: Pick<OwnMachine, "current">;
    backups: Pick<MachineBackups, "current" | "list">;
    requests: Pick<Requests, "receive" | "listen" | "list">;
    changedFiles: Pick<ChangedFiles, "list">;
    usage: Pick<UsageReader, "readOnce">;
  },
): { stop(): Promise<void> } {
  const path = socketIn(runtimeFolder);
  // It stays behind when the service was killed.
  rmSync(path, { force: true });
  const before = process.umask(0o177);
  const server = Bun.serve({
    unix: path,
    async fetch(request, server) {
      server.timeout(request, 0);
      try {
        return await answer(request);
      } catch (error) {
        if (error instanceof AgentProblem) return refuse(error.message, 409);
        if (error instanceof ShapeError) {
          return refuse("The service doesn't understand this command.", 400);
        }
        console.error(error);
        return refuse(
          'Something unexpected went wrong. See "journalctl -u snakeden-agent".',
          500,
        );
      }
    },
  });
  process.umask(before);
  chmodSync(path, 0o600);

  async function answer(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (request.method === "GET" && pathname === "/state") {
      const state: LocalState = {
        ...{ apps: apps.state(), machine: own.current() },
        backups: backups.current(),
        jobs: requests.list(),
      };
      return Response.json(state);
    }
    if (request.method === "GET" && pathname === "/usage") {
      const { apps } = await usage.readOnce();
      return Response.json(
        Object.fromEntries(apps.map(({ app, ...needs }) => [app, needs])),
      );
    }
    if (request.method === "GET" && pathname === "/changes") {
      return Response.json(await changedFiles.list());
    }
    if (request.method === "GET" && pathname === "/backups") {
      const app = searchParams.get("app") ?? "";
      const item = { kind: "app" as const, app };
      return Response.json(await backups.list({ kind: "list-backups", item }));
    }
    if (request.method === "GET" && pathname === "/logs") {
      return await readLogs(request, searchParams);
    }
    if (request.method === "POST" && pathname === "/request") {
      return begin(await request.json());
    }
    return refuse("The service doesn't know this command.", 404);
  }

  /** Answers with the state of the job in one line of JSON each time that it changes. */
  function begin(value: unknown): Response {
    const request = parseRequest(value);
    if (!allowed.includes(request.kind) || !isHandled(request)) {
      throw new AgentProblem(
        "The service doesn't do this for the command line.",
      );
    }
    const id = randomUUID();
    let stop = () => {};
    return stream(
      (write, close) => {
        stop = requests.listen((job) => {
          if (job.id !== id) return;
          write(job);
          if (job.status === "running") return;
          stop();
          close();
        });
        void requests.receive(id, request, { fresh: true });
      },
      () => stop(),
    );
  }

  async function readLogs(
    request: Request,
    query: URLSearchParams,
  ): Promise<Response> {
    const engine = apps.requireEngine();
    const app = query.get("app") ?? "";
    const service = query.get("service") ?? undefined;
    const lines = Number(query.get("lines") ?? 200);
    const job = query.get("job");
    const of: LogOptions["of"] = query.has("failed")
      ? "failed"
      : job
        ? { job }
        : undefined;
    if (!(await engine.list()).some(({ id }) => id === app)) {
      throw new AgentProblem(`This machine has no app called ${app}.`);
    }
    if (!query.has("follow")) {
      const found = await engine.logs(app, { service, lines, of });
      return new Response(found.map(lineOf).join(""));
    }
    const ending = new AbortController();
    request.signal.addEventListener("abort", () => ending.abort());
    const feed = new LogFeed();
    const following = followApp(
      engine,
      { app, service, lines },
      feed,
      ending.signal,
    );
    following.catch(() => feed.ready.resolve());
    return new Response(
      new ReadableStream<Uint8Array>({
        // It's only asked for more when the reader has room, and the feed holds little.
        async pull(controller) {
          await Promise.race([feed.ready.promise, following]);
          const batch = feed
            .take(200 * 1024)
            .map(lineOf)
            .join("");
          if (batch) controller.enqueue(new TextEncoder().encode(batch));
        },
        cancel: () => ending.abort(),
      }),
    );
  }

  return {
    async stop() {
      await server.stop(true);
      rmSync(path, { force: true });
    },
  };
}

const lineOf = (value: unknown) => `${JSON.stringify(value)}\n`;

const refuse = (problem: string, status: number) =>
  Response.json({ problem }, { status });

function stream(
  run: (write: (value: unknown) => void, close: () => void) => void,
  onCancel: () => void,
): Response {
  const encoder = new TextEncoder();
  let isOpen = true;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        run(
          (value) => {
            if (isOpen) controller.enqueue(encoder.encode(lineOf(value)));
          },
          () => {
            if (isOpen) controller.close();
            isOpen = false;
          },
        );
      },
      cancel() {
        isOpen = false;
        onCancel();
      },
    }),
  );
}
