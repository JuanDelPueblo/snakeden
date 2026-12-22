import { expect, test } from "bun:test";
import { cut, encode } from "./message.ts";
import type { PushMessage } from "./shared.ts";

const message: PushMessage = {
  title: "Backup",
  level: "info",
  at: 0,
  tag: "a",
  quiet: false,
  open: "/notifications/1",
  id: 1,
  unread: 1,
};

test("long text is cut between words and never inside a character", () => {
  expect(cut("Short", 100)).toBe("Short");
  expect(cut("One two three four", 14)).toBe("One two…");
  expect(cut("One two three four", 16)).toBe("One two three…");
  // Each family is one character on screen and 18 bytes.
  expect(cut("👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧", 40)).toBe("👨‍👩‍👧👨‍👩‍👧…");
});

test("a message always fits, whatever it holds", () => {
  const long = "https://example.com/".padEnd(5000, "x");
  // These take six bytes each inside JSON.
  const body = "\u0001".repeat(4000);
  const links = [
    { label: "Too long", url: long },
    { label: "L".repeat(500), url: "https://example.com" },
  ];
  const json = encode({
    ...message,
    title: "T".repeat(4000),
    body,
    links,
    open: long,
    icon: long,
  });
  expect(Buffer.byteLength(json)).toBeWithin(2500, 3001);
  expect(JSON.parse(json)).toMatchObject({
    open: "/notifications/1",
    links: [{ url: "https://example.com" }],
  });
  expect(JSON.parse(encode({ ...message, body: "Done" })).body).toBe("Done");
});
