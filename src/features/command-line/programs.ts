import { join } from "node:path";
import { securityHeaders } from "../../core/security-headers.ts";

type Route = () => Promise<Response>;

/**
 * The program for other computers, which is the one that runs on the machines, and the script that puts
 * it there. Nothing in them is secret, so they need no login.
 */
export function commandPrograms(
  folder: string,
  { origin }: URL,
): Record<string, Route> {
  const send = (body: string | Bun.BunFile, type: string, status = 200) =>
    new Response(body, {
      status,
      headers: {
        ...securityHeaders,
        "Content-Type": type,
        "Cache-Control": "no-cache",
      },
    });
  const nothing = () => send("Not found\n", "text/plain; charset=utf-8", 404);
  const program =
    (architecture: string): Route =>
    async () => {
      const file = Bun.file(join(folder, `snakeden-${architecture}.gz`));
      return (await file.exists()) ? send(file, "application/gzip") : nothing();
    };
  return {
    "/command/install.sh": async () => {
      const file = Bun.file(join(folder, "install-command.sh"));
      if (!(await file.exists())) return nothing();
      const script = (await file.text()).replace("@ADDRESS@", origin);
      return send(script, "text/x-shellscript; charset=utf-8");
    },
    "/command/x64.gz": program("x64"),
    "/command/arm64.gz": program("arm64"),
    // Otherwise the page of the web app would be the answer.
    "/command/*": async () => nothing(),
  };
}
