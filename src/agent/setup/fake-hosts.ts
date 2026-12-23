// Pretend hosts for tests without the internet: Cloudflare's API, and a Git host.
import { $ } from "bun";

type Served = { port: number; stop: () => void };

/** The part of Cloudflare's API that setup asks, with one zone and no records. */
export function cloudflare(options: {
  domain: string;
  token: string;
  /** Whether the token may see the DNS records. */
  mayReadRecords?: boolean;
}): Served {
  const { domain, token, mayReadRecords = true } = options;
  const refused = () =>
    Response.json({ success: false, result: null }, { status: 403 });
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (request.headers.get("authorization") !== `Bearer ${token}`) {
        return refused();
      }
      if (pathname === "/client/v4/zones") {
        const isIt = searchParams.get("name") === domain;
        return Response.json({ result: isIt ? [{ id: "pretend-zone" }] : [] });
      }
      return mayReadRecords ? Response.json({ result: [] }) : refused();
    },
  });
  return { port: server.port!, stop: () => void server.stop(true) };
}

/** Serves the bare repositories below `folder` to whoever has the token. */
export function gitHost(options: { folder: string; token: string }): Served {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const login = request.headers.get("authorization") ?? "";
      const [, password] = Buffer.from(login.replace(/^basic /i, ""), "base64")
        .toString()
        .split(":");
      if (password !== options.token)
        return new Response("The token is wrong.\n", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="Git"' },
        });
      const body = await request.arrayBuffer();
      const run = Bun.spawn(["git", "http-backend"], {
        stdin: new Uint8Array(body),
        stdout: "pipe",
        stderr: "ignore",
        env: {
          PATH: process.env.PATH,
          GIT_PROJECT_ROOT: options.folder,
          GIT_HTTP_EXPORT_ALL: "1",
          GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
          REQUEST_METHOD: request.method,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          CONTENT_LENGTH: `${body.byteLength}`,
          HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
          REMOTE_USER: "setup",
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
    },
  });
  return { port: server.port!, stop: () => void server.stop(true) };
}

/** An empty repository that accepts pushes. */
export async function emptyRepository(folder: string): Promise<void> {
  await $`git init --quiet --bare --initial-branch=main ${folder}`.quiet();
  await $`git -C ${folder} config http.receivepack true`.quiet();
}
