/** Turns numbers and vendor texts into words for people. */

const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * Turns TrueNAS alert text, which may contain HTML, into plain text. The result is text and must never
 * be shown as HTML: it can contain "<" again once the entities are decoded.
 */
export function plainText(html: string): string {
  return html
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<(br|\/p|\/div|\/ul|\/ol|\/tr)\b[^>]*>/gi, "\n")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (!name.startsWith("#")) return entities[name.toLowerCase()] ?? whole;
      const code = /^#x/i.test(name)
        ? Number.parseInt(name.slice(2), 16)
        : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n\s*/g, "\n")
    .trim();
}

/** Replaces the TrueNAS word "dataset", but leaves paths and names that contain it alone. */
export function withoutJargon(text: string): string {
  return text.replace(
    /(?<![\w/"'.-])(d)ataset(s?)(?![\w/"'-])/gi,
    (_, first: string, plural: string) =>
      `${first === "D" ? "F" : "f"}older${plural}`,
  );
}

/** Removes the error code in front of a TrueNAS error, for example "[EFAULT] Disk is gone". */
export function cleanReason(reason: string): string {
  const [first = ""] = plainText(reason).split("\n").filter(Boolean);
  const text = withoutJargon(first.replace(/^(\[E\w+\]\s*)+/, "")).trim();
  if (text === "") return "TrueNAS gave no reason.";
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** "TrueNAS Titles Like This" become "TrueNAS titles like this". Names and abbreviations stay. */
export function sentenceCase(title: string): string {
  return title
    .split(" ")
    .map((word, i) =>
      i > 0 && /^[A-Z][a-z]+\W*$/.test(word) ? word.toLowerCase() : word,
    )
    .join(" ");
}

/** For example "90 seconds", "26 hours" or "14 days". */
export function duration(ms: number): string {
  const units: [string, number, number][] = [
    ["day", 86_400_000, 2],
    ["hour", 3_600_000, 2],
    ["minute", 60_000, 2],
  ];
  for (const [name, size, from] of units) {
    if (ms >= size * from) return `${Math.floor(ms / size)} ${name}s`;
  }
  const seconds = Math.round(ms / 1000);
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

export function gigabytes(bytes: number): string {
  return `${Number((bytes / 1024 ** 3).toFixed(1))} GB`;
}
