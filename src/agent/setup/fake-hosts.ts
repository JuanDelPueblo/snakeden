// GitHub and Cloudflare as setup sees them, for tests without the internet.
import { $ } from "bun";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What a token may do with every repository. */
export type Rights = {
  login?: string;
  contents?: "read" | "write";
  pulls?: boolean;
  statuses?: boolean;
  actions?: boolean;
  workflows?: boolean;
  /** May create repositories. */
  create?: boolean;
  /** Only classic tokens have them, for example "read:packages". */
  scopes?: string;
};
export const allRights: Rights = {
  contents: "write",
  ...{ pulls: true, statuses: true, actions: true, workflows: true },
};

type Handler = (request: Request, path: string) => Promise<Response>;

/** Serves the bare repositories below a folder, each one as owner/name.git. */
export function pretendGithub(options: {
  folder: string;
  tokens: Record<string, Rights>;
}): { git: Handler; api: Handler } {
  const { folder, tokens } = options;
  const place = (name: string) => join(folder, `${name}.git`);
  const refuse = (status: number, message: string) =>
    Response.json({ message }, { status });

  async function api(request: Request, path: string): Promise<Response> {
    const token = request.headers.get("authorization")?.split(" ")[1] ?? "";
    const rights = tokens[token];
    if (!rights) return refuse(401, "Bad credentials");
    const { login = "Someone", scopes } = rights;
    if (path === "/user") {
      const headers = { ...(scopes && { "x-oauth-scopes": scopes }) };
      return Response.json({ login }, { headers });
    }
    const [, organization] = /^\/orgs\/([^/]+)\/repos$/.exec(path) ?? [];
    if (request.method === "POST" && (path === "/user/repos" || organization)) {
      if (!rights.create) return refuse(403, "Resource not accessible");
      const { name } = (await request.json()) as { name: string };
      const full = `${(organization ?? login).toLowerCase()}/${name}`;
      if (existsSync(place(full))) return refuse(422, "name already exists");
      await emptyRepository(place(full));
      return Response.json({ full_name: full }, { status: 201 });
    }
    const [, name = "", rest = ""] =
      /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path) ?? [];
    if (!rights.contents || !existsSync(place(name))) {
      return refuse(404, "Not Found");
    }
    if (rest === "") {
      return Response.json({ full_name: name, default_branch: "main" });
    }
    const git = async (...command: string[]) =>
      (await $`git -C ${place(name)} ${command}`.quiet().nothrow()).text();
    if (rest === "/pulls") {
      return rights.pulls ? Response.json([]) : refuse(403, "No");
    }
    if (rest === "/actions/runs") {
      return rights.actions
        ? Response.json({ total_count: 0, workflow_runs: [] })
        : refuse(403, "No");
    }
    if (/^\/commits\/[^/]+\/status$/.test(rest)) {
      return rights.statuses
        ? Response.json({ state: "pending", statuses: [] })
        : refuse(403, "No");
    }
    if (rest === "/commits") {
      const ids = await git("log", "--format=%H", "-n", "20", "main");
      const all = ids.split("\n").filter(Boolean);
      return Response.json(all.map((sha) => ({ sha })));
    }
    if (rest.startsWith("/contents/")) {
      const text = await git("show", `main:${rest.slice(10)}`);
      return text ? new Response(text) : refuse(404, "Not Found");
    }
    return refuse(404, "Not Found");
  }

  async function git(request: Request, path: string): Promise<Response> {
    const url = new URL(request.url);
    const login = request.headers.get("authorization") ?? "";
    const [, token = ""] = Buffer.from(login.replace(/^basic /i, ""), "base64")
      .toString()
      .split(":");
    const { contents, workflows } = tokens[token] ?? {};
    const isPush =
      url.searchParams.get("service") === "git-receive-pack" ||
      path.endsWith("/git-receive-pack");
    if (!contents) {
      return new Response("Invalid username or token.\n", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="GitHub"' },
      });
    }
    if (isPush && contents !== "write") {
      return new Response("Permission denied\n", { status: 403 });
    }
    const body = await request.arrayBuffer();
    const run = Bun.spawn(["git", "http-backend"], {
      stdin: new Uint8Array(body),
      stdout: "pipe",
      stderr: "ignore",
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: folder,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
        REQUEST_METHOD: request.method,
        PATH_INFO: path,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers.get("content-type") ?? "",
        CONTENT_LENGTH: `${body.byteLength}`,
        HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
        REMOTE_USER: "setup",
        MAY_CHANGE_WORKFLOWS: workflows ? "yes" : "",
      },
    });
    const output = Buffer.from(await new Response(run.stdout).arrayBuffer());
    const end = output.indexOf("\r\n\r\n");
    const headers = new Headers();
    for (const line of output.toString("latin1", 0, end).split("\r\n")) {
      const [name, ...value] = line.split(": ");
      if (name) headers.set(name, value.join(": "));
    }
    const status = Number.parseInt(headers.get("status") ?? "200", 10);
    headers.delete("status");
    return new Response(output.subarray(end + 4), { status, headers });
  }
  return { git, api };
}

/** GitHub looks at this too before it takes a push. */
const hook = `#!/bin/sh
[ "$MAY_CHANGE_WORKFLOWS" ] && exit 0
while read -r _ new ref; do
  if git ls-tree -r --name-only "$new" | grep -q '^.github/workflows/'; then
    echo 'refusing to allow a Personal Access Token to create or update workflow without \`workflow\` scope' >&2
    exit 1
  fi
done
`;

/** An empty repository that accepts pushes. */
export async function emptyRepository(folder: string): Promise<void> {
  await $`git init --quiet --bare --initial-branch=main ${folder}`.quiet();
  await $`git -C ${folder} config http.receivepack true`.quiet();
  mkdirSync(join(folder, "hooks"), { recursive: true });
  writeFileSync(join(folder, "hooks/pre-receive"), hook);
  chmodSync(join(folder, "hooks/pre-receive"), 0o755);
}

export type PretendRecord = {
  id: string;
  name: string;
  type: string;
  content: string;
  proxied?: boolean;
};

/** The part of Cloudflare's API that setup and Traefik use, with one zone. */
export function pretendCloudflare(options: {
  domain: string;
  /** What each token may do with the records. */
  tokens: Record<string, "nothing" | "read" | "edit">;
  records: PretendRecord[];
}): Handler {
  const { domain, tokens, records } = options;
  const zone = { id: "pretend-zone", name: domain, status: "active" };
  const success = (result: unknown) =>
    Response.json({
      ...{ success: true, errors: [], messages: [], result },
      ...(Array.isArray(result) && {
        result_info: {
          ...{ page: 1, per_page: 100, total_pages: 1 },
          ...{ count: result.length, total_count: result.length },
        },
      }),
    });
  const failure = (status: number, code: number, message: string) =>
    Response.json(
      {
        ...{ success: false, messages: [], result: null },
        errors: [{ code, message }],
      },
      { status },
    );
  return async (request, path) => {
    const query = new URL(request.url).searchParams;
    const token = request.headers.get("authorization")?.split(" ")[1] ?? "";
    const rights = tokens[token];
    if (!rights) return failure(403, 9109, "Invalid access token");
    const name = query.get("name");
    if (path === "/zones") {
      return success(!name || name === domain ? [zone] : []);
    }
    const [isRecords, id] =
      /^\/zones\/pretend-zone\/dns_records(?:\/([^/]+))?$/.exec(path) ?? [];
    if (!isRecords) return failure(404, 7003, "Could not route to the request");
    const isWrite = request.method !== "GET";
    if (rights === "nothing" || (isWrite && rights !== "edit")) {
      return failure(403, 10_000, "Authentication error");
    }
    if (!isWrite) {
      const type = query.get("type");
      return success(
        records.filter(
          (one) => (!name || one.name === name) && (!type || one.type === type),
        ),
      );
    }
    const at = records.findIndex((one) => one.id === id);
    if (request.method === "DELETE") {
      if (at < 0) return failure(404, 81_044, "Record does not exist.");
      records.splice(at, 1);
      return success({ id });
    }
    const next = (await request.json()) as PretendRecord;
    if (!next.name || !next.type || !next.content) {
      return failure(400, 9005, "Content for the record is invalid.");
    }
    const record = { ...next, id: id ?? Bun.randomUUIDv7() };
    if (request.method === "PUT") records[at] = record;
    else records.push(record);
    return success(record);
  };
}

/** Both on one port, below /git, /api and /cloudflare. */
export function serveHosts(
  github: ReturnType<typeof pretendGithub>,
  cloudflare?: Handler,
) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const [, host, path = ""] = /^\/(\w+)(\/.*)?$/.exec(pathname) ?? [];
      if (host === "git") return github.git(request, path);
      if (host === "api") return github.api(request, path);
      if (host === "cloudflare" && cloudflare) return cloudflare(request, path);
      return new Response("Not found", { status: 404 });
    },
  });
  const at = `http://127.0.0.1:${server.port}`;
  return {
    hosts: { git: `${at}/git`, api: `${at}/api` },
    cloudflareApi: `${at}/cloudflare`,
    stop: () => server.stop(true),
  };
}
