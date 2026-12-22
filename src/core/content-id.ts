/** The id that Git gives to a file with this text, so that two drivers can tell if they mean the same. */
export function contentId(text: string): string {
  const bytes = Buffer.from(text);
  return new Bun.CryptoHasher("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}
