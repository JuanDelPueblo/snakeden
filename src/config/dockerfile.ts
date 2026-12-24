/**
 * The images of the machine itself that a Dockerfile wants to begin with or to copy from. A build doesn't see
 * them, and would ask Docker Hub for such a name, where it could belong to anybody.
 */
export function localImagesIn(dockerfile: string): string[] {
  // A backslash at the end of a line, or a backtick for files that say so, lets it go on in the next one.
  const lines = dockerfile
    .replace(/[\\`][ \t]*\r?\n/g, " ")
    .split(/\r?\n/)
    .flatMap((line) => {
      const [, frontend] = /^\s*#\s*syntax\s*=\s*(\S+)/i.exec(line) ?? [];
      if (frontend) return [`FROM ${frontend}`];
      return /^\s*#/.test(line) ? [] : [line];
    });
  /** What an ARG holds when nobody says otherwise. */
  const values = new Map<string, string>();
  const found = lines.flatMap((line) => {
    const [, word = "", rest = ""] = /^\s*(\w+)\s+(.*)$/s.exec(line) ?? [];
    const filled = rest.replace(
      /\$(?:(\w+)|\{(\w+)(?::?[-+]([^}]*))?\})/g,
      (whole, plain, name, other) =>
        values.get(plain ?? name) ?? other ?? whole,
    );
    switch (word.toUpperCase()) {
      case "ARG":
        for (const [, name, value] of filled.matchAll(
          /(\w+)=("[^"]*"|'[^']*'|\S+)/g,
        )) {
          values.set(name!, value!.replace(/^["']|["']$/g, ""));
        }
        return [];
      case "FROM":
        return [filled.replace(/^(--\S+\s+)*/, "").split(/\s/)[0]!];
      case "COPY":
        return [...filled.matchAll(/(?:^|\s)--from=(\S+)/g)].map(
          ([, image]) => image!,
        );
      case "RUN":
        return [...filled.matchAll(/(?:^|\s)--mount=\S*\bfrom=([^\s,]+)/g)].map(
          ([, image]) => image!,
        );
      default:
        return [];
    }
  });
  const names = found.map((image) => image.replace(/^["']|["']$/g, ""));
  return [...new Set(names.filter((name) => /^local\//i.test(name)))];
}

export const whyNotLocal = (images: string[]): string =>
  `The Dockerfile uses ${images.join(" and ")}, but a build can't use images that the machine has built. Copy the steps of that image into this Dockerfile.`;
