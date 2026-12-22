import type { TopicEvent, TopicMessage } from "../../core/drivers.ts";
import type { Level, Link } from "../../core/types.ts";
import emoji from "./emoji.json";

/** One line of ntfy's JSON stream, as version 2.38 documents it. */
export type NtfyMessage = {
  id: string;
  /** In seconds, like every time in ntfy. */
  time: number;
  /** When ntfy forgets the message. Missing for a message that it never stores. */
  expires?: number;
  /** "message", "message_clear", "message_delete", "open", "keepalive" or "poll_request" */
  event: string;
  topic: string;
  /** Joins a message with its updates. Missing when it equals the id. */
  sequence_id?: string;
  title?: string;
  message?: string;
  /** From 1 to 5. Missing means 3. */
  priority?: number;
  tags?: string[];
  click?: string;
  icon?: string;
  actions?: { action: string; label: string; url?: string }[];
  attachment?: { name: string; url: string };
  content_type?: string;
  /** "base64" when the body isn't text. */
  encoding?: string;
};

export function translate(message: NtfyMessage): TopicEvent | undefined {
  const { topic } = message;
  const id = message.sequence_id ?? message.id;
  switch (message.event) {
    case "message":
      return { kind: "message", topic, id, message: content(message) };
    case "message_clear":
      return { kind: "read", topic, id };
    case "message_delete":
      return { kind: "deleted", topic, id };
    default:
      return undefined;
  }
}

function content(message: NtfyMessage): TopicMessage {
  const { priority = 3, tags = [], attachment } = message;
  let title = message.title || undefined;
  let text = body(message);

  // The ntfy apps put the emoji in front of the title, or of the text when there is no title.
  const icons = tags.filter((tag) => tag in codes).map((tag) => codes[tag]);
  if (icons.length > 0) {
    if (title) title = `${icons.join(" ")} ${title}`;
    else text = `${icons.join(" ")} ${text}`;
  }

  return {
    at: new Date(message.time * 1000).toISOString(),
    level: levelOf(priority),
    silent: priority < 3,
    title,
    text,
    tags: tags.filter((tag) => !(tag in codes)),
    url: webAddress(message.click),
    links: (message.actions ?? []).flatMap(({ action, label, url }): Link[] => {
      const address = action === "view" ? webAddress(url) : undefined;
      return address ? [{ label, url: address }] : [];
    }),
    attachment:
      attachment && webAddress(attachment.url)
        ? { label: attachment.name, url: attachment.url }
        : undefined,
    icon: webAddress(message.icon),
  };
}

/** GitHub's short codes, which are the ones that ntfy knows. From https://github.com/github/gemoji, MIT licence. */
const codes: Record<string, string> = Object.assign(Object.create(null), emoji);

function levelOf(priority: number): Level {
  if (priority >= 5) return "critical";
  return priority === 4 ? "warning" : "info";
}

function body({ message = "", encoding, content_type }: NtfyMessage): string {
  if (encoding === "base64") return "This message can't be shown as text.";
  return content_type === "text/markdown" ? withoutMarkdown(message) : message;
}

function withoutMarkdown(markdown: string): string {
  const block = (text: string) => `${text.trimEnd()}\n\n`;
  return Bun.markdown
    .render(markdown, {
      heading: block,
      paragraph: block,
      blockquote: block,
      code: block,
      list: (text, { depth }) => (depth === 0 ? block(text) : `\n${text}`),
      listItem: (text, { ordered, start = 1, index, depth }) =>
        `${"  ".repeat(depth)}${ordered ? `${start + index}.` : "-"} ${text.trimEnd()}\n`,
      hr: () => "",
      th: (text) => `${text}  `,
      td: (text) => `${text}  `,
      tr: (text) => `${text.trimEnd()}\n`,
      table: block,
      link: (text, { href }) => (text === href ? href : `${text} (${href})`),
      image: (text, { src }) => (text ? `${text} (${src})` : src),
    })
    .trim();
}

/** Other kinds of addresses could run code in the browser or mean nothing there. */
function webAddress(value: string | undefined): string | undefined {
  if (!value || !URL.canParse(value)) return undefined;
  return ["http:", "https:"].includes(new URL(value).protocol)
    ? value
    : undefined;
}
