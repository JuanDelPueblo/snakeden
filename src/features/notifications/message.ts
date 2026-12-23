import type { Entry } from "./inbox.ts";
import { notificationPath, type PushMessage } from "./shared.ts";

/** Push services take 4096 bytes after encryption, and some relays less. */
const mostBytes = 3000;
const mostTitleBytes = 300;
const mostLinkBytes = 600;
/** Browsers show no more than two buttons. */
const mostLinks = 2;

export function pushMessage(
  entry: Entry,
  unread: number,
  quiet: boolean,
): PushMessage {
  const isAlertOver =
    entry.resolvedAt !== undefined && entry.key.startsWith("alert:");
  const links = [
    ...(entry.links ?? []),
    ...(entry.attachment ? [entry.attachment] : []),
  ];
  return {
    title: isAlertOver
      ? entry.endTitle || `Resolved: ${entry.title}`
      : entry.title,
    body: entry.text || undefined,
    level: entry.level,
    at: Date.parse(entry.at),
    tag: entry.key,
    quiet: quiet || entry.silent === true,
    open: entry.url ?? notificationPath(entry.id),
    links: links.length > 0 ? links : undefined,
    icon: entry.icon,
    id: entry.id,
    unread,
  };
}

/** The message as JSON, shortened until it fits. The whole text stays in the inbox. */
export function encode(message: PushMessage): string {
  const fits = (value: string | undefined) =>
    value !== undefined && size(value) <= mostLinkBytes;
  // Half an address leads nowhere, so a long one is left out.
  const links = message.links
    ?.filter(({ url }) => fits(url))
    .slice(0, mostLinks)
    .map(({ label, url }) => ({ label: cut(label, 60), url }));
  const short: PushMessage = {
    ...message,
    title: cut(message.title, mostTitleBytes),
    open:
      message.id === undefined || fits(message.open)
        ? message.open
        : notificationPath(message.id),
    links,
    icon: fits(message.icon) ? message.icon : undefined,
    body: "",
  };
  const left = mostBytes - Buffer.byteLength(JSON.stringify(short));
  return JSON.stringify({
    ...short,
    body: message.body && cut(message.body, left),
  });
}

/** Cuts between words where it can, and never inside an emoji or a letter with accents. */
export function cut(text: string, bytes: number): string {
  if (size(text) <= bytes) return text;
  let used = size("…");
  let end = 0;
  for (const { segment, index } of new Intl.Segmenter().segment(text)) {
    used += size(segment);
    if (used > bytes) break;
    end = index + segment.length;
  }
  const kept = text.slice(0, end);
  const word = /\s/.test(text.charAt(end)) ? end : kept.search(/\s\S*$/);
  return `${(word > 0 && end - word < 40 ? kept.slice(0, word) : kept).trimEnd()}…`;
}

/** The bytes that a text takes inside JSON. */
function size(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}
