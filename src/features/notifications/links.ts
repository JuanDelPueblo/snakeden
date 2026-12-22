/** A piece of a message: plain text, or a web address in it. */
export type Piece = { text: string; url?: string };

/** Characters that turn text around end an address too, or it could look like another one. */
const pattern =
  /\bhttps?:\/\/[^\s<>"\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gi;

/**
 * Finds the web addresses in a text that someone else wrote. The pieces together are exactly the
 * text, so nothing a sender writes can hide or change what the person reads.
 */
export function findLinks(text: string): Piece[] {
  const pieces: Piece[] = [];
  let end = 0;
  for (const { 0: found, index } of text.matchAll(pattern)) {
    const address = withoutEnding(found);
    if (!URL.canParse(address)) continue;
    if (index > end) pieces.push({ text: text.slice(end, index) });
    pieces.push({ text: address, url: address });
    end = index + address.length;
  }
  if (end < text.length) pieces.push({ text: text.slice(end) });
  return pieces;
}

/** The end of a sentence or a bracket around an address isn't part of it. */
function withoutEnding(address: string): string {
  let end = address.length;
  for (;;) {
    const last = address[end - 1] ?? "";
    const opening = { ")": "(", "]": "[" }[last];
    const kept = address.slice(0, end);
    const isUnpaired =
      opening !== undefined &&
      kept.split(opening).length < kept.split(last).length;
    if (!isUnpaired && !/[.,;:!?'*_]/.test(last)) return kept;
    end--;
  }
}
