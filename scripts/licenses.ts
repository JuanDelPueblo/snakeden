// Collects the licences of what others wrote and a build contains. Most of them must be in every copy.
import { readdir } from "node:fs/promises";

const packageFolder = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/;
const isLicense = /^(licen[cs]e|copying|copyright|notice)/i;

/** `files` are the paths of everything that was built, from the root of the repository. */
export async function licensesOf(files: string[]): Promise<string> {
  // The Tailwind plugin puts these into the style sheet without telling the build.
  const styles = await Bun.file("src/web/styles.css").text();
  const imported = [...styles.matchAll(/^@import "([^"]+)"/gm)].map(
    ([, name]) => `node_modules/${name}`,
  );
  const folders = new Set(
    [...files, ...imported].flatMap((file) => packageFolder.exec(file) ?? []),
  );
  const packages = await Promise.all([...folders].sort().map(describe));
  const emoji = await Bun.file("src/drivers/ntfy/emoji-license.txt").text();
  return [
    ...packages,
    `gemoji (names of emoji), MIT\nhttps://github.com/github/gemoji\n\n${emoji}`,
  ].join(`\n${"-".repeat(80)}\n\n`);
}

async function describe(folder: string): Promise<string> {
  const { name, version, license } = await Bun.file(
    `${folder}/package.json`,
  ).json();
  const heading = `${name} ${version}, ${license}\nhttps://www.npmjs.com/package/${name}/v/${version}\n`;
  const names = (await readdir(folder)).filter((file) => isLicense.test(file));
  const texts = names
    .sort()
    .map((file) => Bun.file(`${folder}/${file}`).text());
  return [heading, ...(await Promise.all(texts))].join("\n");
}
