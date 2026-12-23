/**
 * Writes values so that Compose reads exactly these again. Inside double quotes, it replaces variables
 * and what begins with a backslash.
 */
export const writeEnv = (values: Record<string, string>): string =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${quote(value)}\n`)
    .join("");

const quote = (value: string) =>
  `"${value
    .replace(/[\\"$]/g, "\\$&")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")}"`;

/** Reads what `writeEnv` has written. */
export const readEnv = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const end = line.indexOf("=");
        const value = line
          .slice(end + 2, -1)
          .replace(/\\(.)/g, (_, sign: string) =>
            sign === "n" ? "\n" : sign === "r" ? "\r" : sign,
          );
        return [line.slice(0, end), value];
      }),
  );
