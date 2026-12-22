// Builds the server into `dist` and the web app into `dist/web`, ready for `bun start`.
import { cp, exists, rm } from "node:fs/promises";
import { relative } from "node:path";
import tailwind from "bun-plugin-tailwind";
import { serviceWorker } from "../src/core/web-files.ts";
import { licensesOf } from "./licenses.ts";

const shared = {
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  metafile: true,
};

await rm("dist", { recursive: true, force: true });

const app = await Bun.build({
  ...shared,
  entrypoints: ["src/web/index.html"],
  outdir: "dist/web",
  splitting: true,
  // The page is served at every address, so a relative path would point to the wrong place.
  publicPath: "/",
  naming: {
    chunk: "assets/[name]-[hash].[ext]",
    asset: "assets/[name]-[hash].[ext]",
  },
  plugins: [tailwind],
});
if (await exists("src/web/public")) {
  await cp("src/web/public", "dist/web", { recursive: true });
}
// Bun puts all scripts of a page into one file, but this one has to arrive when the others don't.
const firstLoad = await Bun.build({
  ...shared,
  entrypoints: ["src/web/first-load.ts"],
  outdir: "dist/web",
  naming: "assets/[name]-[hash].[ext]",
  format: "iife",
});
const outputs = [...app.outputs, ...firstLoad.outputs];
const nameOf = ({ path }: { path: string }) => `/${relative("dist/web", path)}`;
const pageFile = Bun.file("dist/web/index.html");
const page = (await pageFile.text()).replace(
  '<meta charset="utf-8" />',
  (charset) =>
    `${charset}\n    <script src="${nameOf(firstLoad.outputs[0]!)}"></script>`,
);
// The page names its scripts by their hashes, so it changes with every version of the app.
const version = Bun.hash(page).toString(36);
await pageFile.write(page.replace("<html", `<html data-version="${version}"`));

const builds = [app, firstLoad];

const worker = `src/web/${serviceWorker.source}`;
if (await exists(worker)) {
  const names = outputs.map(nameOf);
  const APP = {
    version,
    files: ["/", ...names.filter((name) => name.startsWith("/assets/"))],
  };
  builds.push(
    await Bun.build({
      ...shared,
      define: { ...shared.define, APP: JSON.stringify(APP) },
      entrypoints: [worker],
      outdir: "dist/web",
    }),
  );
}

const server = await Bun.build({
  metafile: true,
  // Not minified, because the log shows the lines around an error.
  entrypoints: ["src/main.ts"],
  target: "bun",
  outdir: "dist",
  // Only the development server imports the page.
  external: ["*.html"],
});

// The second half of setup. Only the image for setup starts it.
const setup = await Bun.build({
  metafile: true,
  entrypoints: ["src/setup/main.ts"],
  target: "bun",
  outdir: "dist",
  naming: "setup.js",
});
builds.push(server, setup);

const files = builds.flatMap(({ metafile }) => Object.keys(metafile!.inputs));
await Bun.write("dist/licenses.txt", await licensesOf(files));
