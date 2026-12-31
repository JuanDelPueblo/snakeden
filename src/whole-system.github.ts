/** A GitHub that a real machine can use, for tests. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

type Result = { code: number; out: string };
/** Never blocks, because the den and GitHub are in this process. */
export async function start(
  command: string[],
  input?: Uint8Array | string,
): Promise<Result> {
  const child = Bun.spawn(command, {
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    ...{ stdout: "pipe", stderr: "pipe" },
  });
  const [out, error] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, out: `${out}${error}`.trim() };
}
export async function must(
  command: string[],
  input?: Uint8Array | string,
): Promise<string> {
  const { code, out } = await start(command, input);
  if (code !== 0) throw new Error(`${command.join(" ")}\n${out}`);
  return out;
}

/** A rented computer can have a program of its own there for a moment. */
async function portIsFree(port: number) {
  for (let i = 0; ; i++) {
    try {
      await Bun.serve({ port, fetch: () => new Response() }).stop(true);
      return;
    } catch (error) {
      if (i === 30) {
        const { out } = await start(["ss", "-ltnp", `sport = :${port}`]);
        throw new Error(`Port ${port} stays in use:\n${out}`, {
          cause: error,
        });
      }
      await Bun.sleep(1000);
    }
  }
}

/** GitHub with a certificate, as Git on the machine wants it. SOPS comes from the real one. With 0, the port is
 * any that is free. */
export async function serveGithub(folder: string, git: string, port = 443) {
  const openssl = (...args: string[]) =>
    must(["openssl", ...args.map((one) => one.replace("@", folder))]);
  writeFileSync(join(folder, "names"), "subjectAltName=DNS:github.com\n");
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"];
  await openssl(
    ...["req", "-x509", "-nodes", ...key, "-days", "2", "-subj", "/CN=Test"],
    ...["-keyout", "@/ca.key", "-out", "@/ca.pem"],
  );
  await openssl(
    ...["req", "-nodes", ...key, "-subj", "/CN=github.com"],
    ...["-keyout", "@/github.key", "-out", "@/github.csr"],
  );
  await openssl(
    ...["x509", "-req", "-in", "@/github.csr", "-CA", "@/ca.pem"],
    ...["-CAkey", "@/ca.key", "-CAcreateserial", "-days", "2"],
    ...["-extfile", "@/names", "-out", "@/github.pem"],
  );
  if (port) await portIsFree(port);
  return Bun.serve({
    ...{ port, idleTimeout: 120 },
    tls: {
      cert: Bun.file(join(folder, "github.pem")),
      key: Bun.file(join(folder, "github.key")),
    },
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const isReal = pathname.startsWith("/getsops/");
      const answer = await fetch(
        (isReal ? "https://github.com" : git) + pathname + search,
        {
          ...{ method: request.method, headers: request.headers },
          ...(request.method === "POST" && {
            body: await request.arrayBuffer(),
          }),
        },
      );
      const headers = new Headers(answer.headers);
      for (const name of ["content-encoding", "content-length"]) {
        headers.delete(name);
      }
      return new Response(await answer.arrayBuffer(), {
        ...{ status: answer.status, headers },
      });
    },
  });
}
