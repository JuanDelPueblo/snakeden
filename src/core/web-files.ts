import { existsSync } from "node:fs";
import { join } from "node:path";
import { Glob, type HTMLBundle } from "bun";
import { securityHeaders } from "./security-headers.ts";

type Route = (request: Request) => Response | Promise<Response>;
type Routes = Record<string, Route>;

/** Where a script that isn't part of the page lives, and the address that it needs. */
export const serviceWorker = {
  source: "service-worker.ts",
  path: "/service-worker.js",
};

/**
 * Which version of the web app is in this folder, as `scripts/build.ts` wrote it into the page. It
 * comes from the files, so it is another one only when the app is.
 */
export async function webVersion(folder: string): Promise<string | undefined> {
  const page = Bun.file(join(folder, "index.html"));
  if (!(await page.exists())) return undefined;
  return /data-version="(\w+)"/.exec(await page.text())?.[1];
}

/**
 * The app as `scripts/build.ts` wrote it, held in memory. Every address that isn't a file gets the
 * page, because the page itself decides what to show there.
 */
export async function builtApp(folder: string): Promise<Routes> {
  const routes: Routes = {};
  for (const name of new Glob("**/*").scanSync(folder)) {
    // These names contain a hash of the content.
    const isHashed = name.startsWith("assets/");
    routes[`/${name}`] = await serveFile(
      join(folder, name),
      isHashed ? "public, max-age=31536000, immutable" : "no-cache",
    );
  }
  const showPage = routes["/index.html"];
  if (!showPage) throw new Error(`${folder} has no app. Run: bun run build`);
  const nothing = () =>
    new Response("Not found", { status: 404, headers: securityHeaders });
  return {
    ...routes,
    // After an update, an open page can ask for a script that is gone. The page itself would be a
    // wrong answer to that, and a service worker would keep it as if it were the script.
    "/assets/*": nothing,
    "/*": (request) => {
      const wants = request.headers.get("sec-fetch-dest") ?? "document";
      return wants === "document" || wants === "empty"
        ? showPage(request)
        : nothing();
    },
  };
}

/**
 * The app from its sources, with hot reload. Bun's development server answers for the page and has
 * no way to add headers, so the content policy only applies to the built app.
 */
export async function appFromSource(
  page: HTMLBundle,
  folder: string,
): Promise<Record<string, Route | HTMLBundle>> {
  const routes: Record<string, Route | HTMLBundle> = {};
  const publicFolder = join(folder, "public");
  if (existsSync(publicFolder)) {
    for (const name of new Glob("**/*").scanSync(publicFolder)) {
      routes[`/${name}`] = await serveFile(
        join(publicFolder, name),
        "no-cache",
      );
    }
  }
  const worker = join(folder, serviceWorker.source);
  if (existsSync(worker)) {
    routes[serviceWorker.path] = () => buildServiceWorker(worker);
  }
  return { ...routes, "/*": page };
}

async function serveFile(path: string, cacheControl: string): Promise<Route> {
  const file = Bun.file(path);
  const content = await file.bytes();
  const isText = /^text\/|javascript|json|svg/.test(file.type);
  const zipped = isText ? Bun.gzipSync(content, { level: 9 }) : undefined;
  const headers = {
    "Content-Type": file.type,
    "Cache-Control": cacheControl,
    ETag: `"${Bun.hash(content).toString(36)}"`,
    ...(zipped && { Vary: "Accept-Encoding" }),
    ...securityHeaders,
  };
  return (request) => {
    if (request.headers.get("if-none-match") === headers.ETag) {
      return new Response(null, { status: 304, headers });
    }
    return zipped && request.headers.get("accept-encoding")?.includes("gzip")
      ? new Response(zipped, {
          headers: { ...headers, "Content-Encoding": "gzip" },
        })
      : new Response(content, { headers });
  };
}

async function buildServiceWorker(source: string): Promise<Response> {
  const built = await Bun.build({ entrypoints: [source], target: "browser" });
  return new Response(built.outputs[0], {
    headers: { ...securityHeaders, "Content-Type": "text/javascript" },
  });
}
