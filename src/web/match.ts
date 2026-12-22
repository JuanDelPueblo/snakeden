/**
 * Scores an entry of the palette for what a person typed, from 0 for no match to 1. A match at the
 * start of a word beats one inside a word, and a name beats other words.
 */
export function match(_key: string, search: string, keywords: string[] = []) {
  const wanted = search.trim().toLowerCase();
  const [name = "", ...words] = keywords.map((word) => word.toLowerCase());
  if (name.startsWith(wanted)) return 1;
  if (name.includes(` ${wanted}`)) return 0.8;
  if (name.includes(wanted)) return 0.6;
  // Every typed word may be found somewhere else, for example "jelly home".
  const all = [name, ...words].join(" ");
  return wanted.split(/\s+/).every((part) => all.includes(part)) ? 0.3 : 0;
}
