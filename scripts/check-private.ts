// Fails if a tracked file or a commit message contains a private term, such as
// a real domain or address. Terms come from the PRIVATE_TERMS variable or the
// ignored file .private-terms, one per line. Logs are public, so a match is
// reported by its place and never by the term itself.
import { $ } from "bun";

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
  const commits = (await $`git log -z --format=%h%n%B`.text())
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [hash = "", ...message] = entry.split("\n");
      return { name: `commit ${hash}`, content: message.join("\n") };
    });

  const matches = findMatches([...files, ...commits], terms);
  if (matches.length > 0) {
    console.error(`Private terms found:\n${matches.join("\n")}`);
    process.exit(1);
  }
  console.log(
    `No private terms in ${files.length} files and ${commits.length} commit messages.`,
  );
}
