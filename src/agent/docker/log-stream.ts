import type { LogLine } from "./types.ts";

/** What one line of a log can have. The rest of it is dropped. */
const longestLine = 16 * 1024;

type Stream = LogLine["stream"];

/**
 * Takes the output of a container apart. Docker puts 8 bytes in front of each piece, with its stream and
 * its length, unless the container has a terminal. A piece can end in the middle of a line.
 */
export class LogReader {
  private readonly service: string;
  private readonly hasTerminal: boolean;
  private rest = Buffer.alloc(0);
  private readonly open: Record<Stream, { text: string; reader: TextDecoder }> =
    {
      stdout: { text: "", reader: new TextDecoder() },
      stderr: { text: "", reader: new TextDecoder() },
    };

  constructor(service: string, hasTerminal: boolean) {
    this.service = service;
    this.hasTerminal = hasTerminal;
  }

  read(bytes: Uint8Array): LogLine[] {
    if (this.hasTerminal) return this.take("stdout", bytes);
    const lines: LogLine[] = [];
    this.rest = Buffer.concat([this.rest, bytes]);
    while (this.rest.length >= 8) {
      const end = 8 + this.rest.readUInt32BE(4);
      if (this.rest.length < end) break;
      const stream = this.rest[0] === 2 ? "stderr" : "stdout";
      lines.push(...this.take(stream, this.rest.subarray(8, end)));
      this.rest = this.rest.subarray(end);
    }
    return lines;
  }

  /** What came without the end of a line. */
  end(): LogLine[] {
    return (["stdout", "stderr"] as const).flatMap((stream) => {
      const { text } = this.open[stream];
      this.open[stream].text = "";
      return text ? [this.line(stream, text)] : [];
    });
  }

  private take(stream: Stream, bytes: Uint8Array): LogLine[] {
    const open = this.open[stream];
    const lines = (
      open.text + open.reader.decode(bytes, { stream: true })
    ).split("\n");
    open.text = lines.pop()!.slice(0, longestLine);
    return lines.map((line) => this.line(stream, line));
  }

  private line(stream: Stream, line: string): LogLine {
    // 2026-12-22T10:00:00.123456789Z and a space, because it was asked for the time.
    const [, second, fraction, text] =
      /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3})\d*)?Z ?(.*)$/s.exec(
        line,
      ) ?? [];
    return {
      ...(second && { at: `${second}.${(fraction ?? "").padEnd(3, "0")}Z` }),
      service: this.service,
      stream,
      text: (text ?? line).replace(/\r$/, "").slice(0, longestLine),
    };
  }
}
