/** Lines of NAME=value. The value is taken as it is, without quotes or variables. */
export function parseValues(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const name = nameIn(line);
    if (name) values[name] = line.slice(line.indexOf("=") + 1);
  }
  return values;
}

export function nameIn(line: string): string | undefined {
  return /^([A-Za-z_]\w*)=/.exec(line)?.[1];
}
