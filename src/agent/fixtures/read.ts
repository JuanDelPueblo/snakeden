import { readdirSync, readFileSync } from "node:fs";

/** What the program said, for example `fixture("smartctl/vm-sata.out")`. */
export const fixture = (name: string): string =>
  readFileSync(`${import.meta.dir}/${name}`, "utf8");

/** The paths of all fixtures of a program. */
export const fixturesOf = (program: string): string[] =>
  readdirSync(`${import.meta.dir}/${program}`, { recursive: true })
    .map((file) => `${program}/${file}`)
    .filter((file) => /\.(out|json|mountinfo)$/.test(file));

/** Follows the links that existed when the pools were recorded. */
export function followLinks(file: string): (path: string) => Promise<string> {
  const links = new Map(
    fixture(file)
      .trim()
      .split("\n")
      .map((line) => line.split(" ") as [string, string]),
  );
  return async (path) => {
    const real = links.get(path);
    if (!real) throw new Error(`There is no ${path}.`);
    return real;
  };
}
