const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  nbsp: " ",
  // Renovate puts this invisible space into names and numbers, so that GitHub makes no links of them.
  "#8203": "",
};

/**
 * The release notes in a pull request of Renovate, as plain text. They stand between two headings that
 * Renovate writes itself. The result is only ever shown as text, so a tag that slips through does no
 * harm.
 */
export function releaseNotes(body: string | null): string | undefined {
  const [, rest] = (body ?? "")
    .replaceAll("\r\n", "\n")
    .split(/^### Release Notes\n/m);
  if (rest === undefined) return undefined;
  const text = rest
    .split(/^---\n\n### Configuration\n/m)[0]!
    .replace(/<!--.*?-->/gs, "")
    .replace(/^\[Compare Source\]\(.*\)$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^[\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/^#{1,6} +/gm, "")
    .replace(/^([ \t]*)\* /gm, "$1- ")
    .replace(/\*\*|__|`/g, "")
    .replace(/&(#?\w+);/g, (whole, name) => entities[name] ?? whole)
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text || undefined;
}
