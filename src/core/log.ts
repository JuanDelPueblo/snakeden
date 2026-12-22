const secrets = new Set<string>();

/** From now on the log shows "[hidden]" in place of these values, even inside a vendor's error. */
export function hideInLog(values: string[]): void {
  for (const value of values) if (value !== "") secrets.add(value);
}

export function logError(what: string, error: unknown): void {
  let text = `${what}: ${Bun.inspect(error)}`;
  for (const secret of secrets) text = text.replaceAll(secret, "[hidden]");
  console.error(text);
}
