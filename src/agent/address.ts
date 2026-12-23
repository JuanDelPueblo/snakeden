/** Checks an address of the den. Without TLS, only the same machine is allowed. */
export function denAddress(value: string): string | undefined {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) {
    return undefined;
  }
  if (url.pathname !== "/") return undefined;
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  return url.protocol === "https:" || (url.protocol === "http:" && local)
    ? url.origin
    : undefined;
}
