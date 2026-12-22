import { expect, test } from "bun:test";
import { type NtfyMessage, translate } from "./messages.ts";

function read(fields: Partial<NtfyMessage>) {
  const event = translate({
    id: "a",
    time: 1,
    event: "message",
    topic: "t",
    ...fields,
  });
  if (event?.kind !== "message") throw new Error("Not a message.");
  return event.message;
}

test("emoji go in front of the title, or of the text when there is none", () => {
  const tags = ["warning", "server-1", "skull", "constructor"];
  expect(read({ title: "Hot", message: "80 degrees", tags })).toMatchObject({
    title: "⚠️ 💀 Hot",
    text: "80 degrees",
    tags: ["server-1", "constructor"],
  });
  expect(read({ message: "80 degrees", tags })).toMatchObject({
    title: undefined,
    text: "⚠️ 💀 80 degrees",
  });
});

test("only web addresses can be opened", () => {
  const url = "javascript:alert(1)";
  const message = read({
    click: url,
    icon: "data:image/svg+xml,x",
    attachment: { name: "x", url: "file:///etc/passwd" },
    actions: [
      { action: "view", label: "Bad", url },
      { action: "view", label: "Good", url: "https://example.com" },
      { action: "http", label: "Run", url: "https://example.com" },
    ],
  });
  expect(message).toMatchObject({
    url: undefined,
    icon: undefined,
    attachment: undefined,
    links: [{ label: "Good", url: "https://example.com" }],
  });
});

test("Markdown becomes plain text, but only when the message says that it is Markdown", () => {
  const message =
    "# Backup\n\n**Done** in `3 min`, see [the log](https://example.com/log)\n\n- photos\n- files\n  - taxes\n\n1. snake_case * 2 &amp; <b>x</b>";
  expect(read({ message, content_type: "text/markdown" }).text).toBe(
    "Backup\n\nDone in 3 min, see the log (https://example.com/log)\n\n- photos\n- files\n  - taxes\n\n1. snake_case * 2 & <b>x</b>",
  );
  expect(read({ message }).text).toBe(message);
});
