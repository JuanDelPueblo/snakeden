/** How deep the machine looks below each pool when listing folders. */
export const listedDepth = 3;

/** A plain path below `/mnt/<pool>`, or undefined when it is not one. */
export function parseFolder(
  path: string,
): { pool: string; depth: number } | undefined {
  if (path.length > 1000 || path.endsWith("/") || /[\p{Cc}"\\%]/u.test(path)) {
    return undefined;
  }
  const parts = path.split("/");
  if (parts[0] !== "" || parts[1] !== "mnt") return undefined;
  const pool = parts[2];
  if (!pool) return undefined;
  if (
    parts.some(
      (part, index) =>
        index > 0 && (part === "" || part === "." || part === ".."),
    )
  )
    return undefined;
  return { pool, depth: parts.length - 3 };
}
