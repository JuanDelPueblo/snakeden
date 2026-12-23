export type Protocol = "tcp" | "udp";

/** One port, or several in a row. */
export type Range = { from: number; to: number };

/** Undefined when it isn't a port, or a range such as 5000-5010. */
export function readRange(text: string): Range | undefined {
  const [, from, to] = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(text) ?? [];
  if (!from) return undefined;
  const range = { from: Number(from), to: Number(to ?? from) };
  const isRight = range.from > 0 && range.from <= range.to && range.to < 65536;
  return isRight ? range : undefined;
}

export type OpenPort = Range & { protocol: Protocol };

/** Reads "53/udp" or "5000-5010/tcp", as `ports` in app.toml and machine.toml has them. */
export function readOpenPort(text: string): OpenPort | undefined {
  const [, numbers = "", protocol] = /^([\d-]+)\/(tcp|udp)$/.exec(text) ?? [];
  const range = readRange(numbers);
  return range && { ...range, protocol: protocol as Protocol };
}

export const openPortRule = {
  is: (text: string) => readOpenPort(text) !== undefined,
  hint: 'Write a port and tcp or udp, such as "53/udp".',
};

export const portText = ({ from, to, protocol }: OpenPort) =>
  `${from === to ? from : `${from}-${to}`}/${protocol}`;

export const overlaps = (a: OpenPort, b: OpenPort) =>
  a.protocol === b.protocol && a.from <= b.to && b.from <= a.to;
