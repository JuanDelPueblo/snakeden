// Fails if a tracked file, a commit message, the author of a commit or a line that any commit in the
// history added contains a private term, such as a real domain or address. Terms come from the PRIVATE_TERMS variable or the
// ignored file .private-terms, one per line. Logs are public, so a match is
// reported by its place and never by the term itself.
import { $ } from "bun";

/**
 * GitHub writes the account's name and email into a merge. Commits from before this time are public
 * already, so only a rewritten history could change them.
 */
const authorsCheckedFrom = "2026-12-22T18:00:00Z";

export type Source = { name: string; content: string };

export function parseTerms(input: string): string[] {
  return input
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

export function findMatches(sources: Source[], terms: string[]): string[] {
  const matches: string[] = [];
  const has = (value: string) =>
    terms.some((term) => value.toLowerCase().includes(term));

  for (const [index, { name, content }] of sources.entries()) {
    const nameIsPrivate = has(name);
    const label = nameIsPrivate ? `source ${index + 1}` : name;
    if (nameIsPrivate) matches.push(`${label}: the name itself`);
    for (const [line, value] of content.split("\n").entries()) {
      if (has(value)) matches.push(`${label}: line ${line + 1}`);
    }
  }
  return matches;
}

/**
 * Names each commit and file with a term in a line that the commit added. `log` is a patch from Git in
 * which a line with NUL and the commit's id comes before each commit.
 */
export function findInHistory(log: string, terms: string[]): string[] {
  const places = new Set<string>();
  const has = (value: string) => terms.some((term) => value.includes(term));
  let commit = "";
  let file = "";
  for (const line of log.split("\n")) {
    if (line.startsWith("\0")) {
      commit = line.slice(1);
      continue;
    }
    const name = line.match(/^diff --(?:git a\/.* b\/|cc )(.*)$/)?.[1];
    if (name !== undefined) file = name;
    // What a commit removed was added by an earlier one. A merge has a column for each parent.
    if (/^ *-/.test(line) || !has(line.toLowerCase())) continue;
    const label = has(file.toLowerCase()) ? "a file with a private name" : file;
    places.add(`commit ${commit}: ${label}`);
  }
  return [...places];
}

if (import.meta.main) {
  const file = Bun.file(".private-terms");
  const terms = parseTerms(
    process.env.PRIVATE_TERMS ||
      ((await file.exists()) ? await file.text() : ""),
  );
  if (terms.length === 0) {
    console.error(
      "No private terms found. Set PRIVATE_TERMS or create .private-terms with one term per line.",
    );
    process.exit(1);
  }

  const names = (await $`git ls-files -z`.text()).split("\0").filter(Boolean);
  const files = await Promise.all(
    names.map(async (name) => ({ name, content: await Bun.file(name).text() })),
  );
  const readLog = (label: string, log: string) =>
    log
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const [hash = "", ...rest] = entry.split("\n");
        return { name: `${label} ${hash}`, content: rest.join("\n") };
      });
  const commits = readLog("commit", await $`git log -z --format=%h%n%B`.text());
  const authors = readLog(
    "author or committer of commit",
    await $`git log -z --since=${authorsCheckedFrom} --format=%h%n%an%x20%ae%x20%cn%x20%ce`.text(),
  );
  const history =
    await $`git -c core.quotePath=false log --patch --cc --unified=0 --text --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --format=%x00%h`.text();

  const matches = [
    ...findMatches([...files, ...commits, ...authors], terms),
    ...findInHistory(history, terms),
  ];
  if (matches.length > 0) {
    console.error(`Private terms found:\n${matches.join("\n")}`);
    process.exit(1);
  }
  console.log(
    `No private terms in ${files.length} files and ${commits.length} commits.`,
  );
  const isShallow = await $`git rev-parse --is-shallow-repository`.text();
  if (isShallow.trim() === "true") {
    console.log("Older commits may be missing, because this clone is shallow.");
  }
}
