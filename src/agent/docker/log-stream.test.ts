import { expect, test } from "bun:test";
import { LogReader } from "./log-stream.ts";

const piece = (stream: 1 | 2, text: string) => {
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(Buffer.byteLength(text), 4);
  return Buffer.concat([head, Buffer.from(text)]);
};

test("puts lines together, however they were cut", () => {
  const all = Buffer.concat([
    piece(1, "2026-12-22T10:00:00.123456789Z one é"),
    piece(2, "2026-12-22T10:00:01Z oh no\r\n"),
    piece(1, " more\n2026-12-22T10:00:02.5Z \nlast"),
  ]);
  for (const size of [1, 7, 1000]) {
    const reader = new LogReader("web", false);
    const lines = [];
    for (let i = 0; i < all.length; i += size) {
      lines.push(...reader.read(all.subarray(i, i + size)));
    }
    lines.push(...reader.end());
    const web = { service: "web" };
    expect(lines).toEqual([
      ...[{ ...web, at: "2026-12-22T10:00:01.000Z" }].map((line) => ({
        ...{ ...line, stream: "stderr" as const, text: "oh no" },
      })),
      {
        ...{ ...web, at: "2026-12-22T10:00:00.123Z", stream: "stdout" },
        text: "one é more",
      },
      {
        ...{ ...web, at: "2026-12-22T10:00:02.500Z", stream: "stdout" },
        text: "",
      },
      { ...web, stream: "stdout", text: "last" },
    ]);
  }
});

test("a container with a terminal has no pieces", () => {
  const reader = new LogReader("web", true);
  const [line] = reader.read(Buffer.from("2026-12-22T10:00:00Z hello\r\n"));
  expect(line).toMatchObject({ stream: "stdout", text: "hello" });
});
