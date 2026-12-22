const secrets = new Set<string>();

/** From now on the log shows "[hidden]" in place of these values, even inside a vendor's error. */
export function hideInLog(values: string[]): void {
  for (const value of values) if (value !== "") secrets.add(value);
}

export function logError(what: string, error: unknown): void {
  // Bun puts the lines of the program around the mistake first. The stack below tells the same.
  const details = Bun.inspect(error).replace(/^ *(\d+ \|.*|\^)\n/gm, "");
  let text = `${what}: ${details}`;
  for (const secret of secrets) text = text.replaceAll(secret, "[hidden]");
  console.error(text);
}
