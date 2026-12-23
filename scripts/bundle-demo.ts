import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BunPlugin } from "bun";
import tailwind from "bun-plugin-tailwind";

const root = fileURLToPath(new URL("..", import.meta.url));
const platform = (name: string) => join(root, "src/demo/platform", name);

/** What stands in for the parts of Bun and Node that a browser doesn't have. */
const standIns: Record<string, string> = {
  "bun:sqlite": platform("sqlite.ts"),
  "node:async_hooks": platform("rest.ts"),
  "node:crypto": platform("crypto.ts"),
  "node:dns/promises": platform("rest.ts"),
  "node:fs": platform("files.ts"),
  "node:net": platform("rest.ts"),
  "node:zlib": platform("rest.ts"),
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
/** The script and the style sheet of the page. Fails when the den uses something of Bun or Node that has no stand-in. */
export const bundleDemo = () =>
  Promise.all([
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
