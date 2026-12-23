// Builds the demo into `dist-demo`: the web app and the den with the pretend homelab, in one page without a
// server. The page can be at any address, also inside of another one.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BunPlugin } from "bun";
import tailwind from "bun-plugin-tailwind";
import { buildHomelab } from "../src/drivers/sample/homelab.ts";
import { catalog } from "../src/features/apps/install/catalog.ts";
import { licensesOf } from "./licenses.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const folder = join(root, "dist-demo");
const platform = (name: string) => join(root, "src/demo/platform", name);

/** What stands in for the parts of Bun and Node that a browser doesn't have. */
const standIns: Record<string, string> = {
  "bun:sqlite": platform("sqlite.ts"),
  "node:async_hooks": platform("rest.ts"),
  "node:crypto": platform("crypto.ts"),
  "node:dns/promises": platform("rest.ts"),
  "node:fs": platform("files.ts"),
  "node:net": platform("rest.ts"),
  "web-push": platform("rest.ts"),
};
const inBrowser: BunPlugin = {
  name: "in-browser",
  setup(build) {
    build.onResolve({ filter: /^(bun:|node:|web-push$)/ }, ({ path }) => {
      const standIn = standIns[path];
      return standIn ? { path: standIn } : undefined;
    });
    // The one that needs neither a second file nor WebAssembly, which a page may not be allowed. It asks
    // whoever uses it to stop that, in the console of everybody who opens the page.
    build.onResolve({ filter: /^sql\.js$/ }, () => ({
      path: join(root, "node_modules/sql.js/dist/sql-asm.js"),
    }));
    build.onLoad({ filter: /sql-asm\.js$/ }, async ({ path }) => ({
      contents: (await Bun.file(path).text()).replace(
        /console\.warn\(\s*"sql\.js: the asm\.js[^;]*;/,
        "",
      ),
      loader: "js",
    }));
  },
};

await rm(folder, { recursive: true, force: true });
const shared = {
  minify: true,
  metafile: true,
  target: "browser" as const,
  define: {
    "process.env.NODE_ENV": '"production"',
    // A page can't replace these two by itself.
    location: "denLocation",
    localStorage: "denStorage",
  },
};
const [script, styles] = await Promise.all([
  Bun.build({
    ...shared,
    entrypoints: [join(root, "src/demo/main.tsx")],
    format: "iife",
    plugins: [inBrowser],
  }),
  Bun.build({
    ...shared,
    entrypoints: [join(root, "src/demo/styles.css")],
    plugins: [tailwind],
  }),
]);

/** The pictures of apps, which the page can't load by itself. Those that don't come are letters there. */
async function loadPictures(): Promise<Record<string, string>> {
  const { apps, bookmarks } = buildHomelab("homelab");
  const all = JSON.stringify([apps, bookmarks, catalog]).matchAll(
    /(https:[\w./-]+\/dashboard-icons)\/\w+\/([\w-]+)\.\w+/g,
  );
  // The same picture is there in several formats, and this one is the smallest.
  const wanted = new Map(
    [...all].map(([, from, name]) => [name!, `${from}/svg/${name}.svg`]),
  );
  const found = await Promise.all(
    [...wanted].map(async ([name, url]) => {
      try {
        const answer = await fetch(url, {
          signal: AbortSignal.timeout(20_000),
        });
        if (!answer.ok) return [];
        const data = Buffer.from(await answer.bytes()).toString("base64");
        return [[name, `data:image/svg+xml;base64,${data}`] as const];
      } catch {
        return [];
      }
    }),
  );
  const pictures = found.flat();
  console.log(`The demo has ${pictures.length} of ${wanted.size} pictures.`);
  return Object.fromEntries(pictures);
}

async function licenseOfPictures(): Promise<string> {
  const url = `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/LICENSE`;
  const answer = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
  }).catch(() => undefined);
  return answer?.ok ? await answer.text() : "";
}

// "Start over" runs all of it again.
const text = await script.outputs[0]!.text();
await Bun.write(
  join(folder, "demo.js"),
  `globalThis.demoPictures=${JSON.stringify(await loadPictures())};globalThis.startDemo=()=>{${text}\n};startDemo();\n`,
);
await Bun.write(join(folder, "demo.css"), styles.outputs[0]!);
for (const [from, to] of [
  ["src/demo/index.html", "index.html"],
  ["src/web/public/icons/icon.svg", "icon.svg"],
] as const) {
  await Bun.write(join(folder, to), Bun.file(join(root, from)));
}
const files = [script, styles].flatMap(({ metafile }) =>
  Object.keys(metafile!.inputs),
);
const dashboardIcons = `Dashboard Icons (the pictures of apps), Apache-2.0
https://github.com/homarr-labs/dashboard-icons
Each picture is a trademark of the project that it stands for.

${await licenseOfPictures()}`;
await Bun.write(
  join(folder, "licenses.txt"),
  `${await licensesOf(files)}\n${"-".repeat(80)}\n\n${dashboardIcons}`,
);
