// Builds the demo into `dist-demo`: the web app and the den with the pretend homelab, in one page without a
// server. The page can be at any address, also inside of another one.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHomelab } from "../src/drivers/sample/homelab.ts";
import { catalog } from "../src/features/apps/install/catalog.ts";
import { bundleDemo } from "./bundle-demo.ts";
import { licensesOf } from "./licenses.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const folder = join(root, "dist-demo");

await rm(folder, { recursive: true, force: true });
const [script, styles] = await bundleDemo();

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
