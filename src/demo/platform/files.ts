/** `node:fs` for the demo, in memory. */
const files = new Map<string, string>();

export function existsSync(path: string): boolean {
  return files.has(path);
}

export function readFileSync(path: string): string {
  const text = files.get(path);
  if (text === undefined) throw fileError("ENOENT", path);
  return text;
}

export function writeFileSync(
  path: string,
  text: string,
  { flag }: { flag?: string } = {},
): void {
  if (flag === "wx" && files.has(path)) throw fileError("EEXIST", path);
  files.set(path, text);
}

export function renameSync(from: string, to: string): void {
  files.set(to, readFileSync(from));
  files.delete(from);
}

export function rmSync(path: string): void {
  files.delete(path);
}

export function chmodSync(): void {}

const fileError = (code: string, path: string) =>
  Object.assign(new Error(`${code}: ${path}`), { code });

export default {};
