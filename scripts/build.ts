// Builds the server into `dist` and the web app into `dist/web`, ready for `bun start`.
import { cp, exists, rm } from "node:fs/promises";
import tailwind from "bun-plugin-tailwind";
import { serviceWorker } from "../src/core/web-files.ts";

const shared = {
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
};

await rm("dist", { recursive: true, force: true });

await Bun.build({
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
const worker = `src/web/${serviceWorker.source}`;
if (await exists(worker)) {
  await Bun.build({ ...shared, entrypoints: [worker], outdir: "dist/web" });
}

await Bun.build({
  minify: true,
  entrypoints: ["src/main.ts"],
  target: "bun",
  outdir: "dist",
  // Only the development server imports the page.
  external: ["*.html"],
});
