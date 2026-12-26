import type { Bookmark, HomeLink } from "./types.ts";

export const linkGroup = "Links";
export const maxLinks = 100;
export const maxLinkName = 80;
export const maxAddress = 2048;

export function bookmarkOf({ id, name, url }: HomeLink): Bookmark {
  return { linkId: id, name, url, group: linkGroup };
}

/** Local addresses and plain HTTP are common on a home network. */
export function addressProblem(address: string): string | undefined {
  if (address.length > maxAddress) return "Enter a shorter address.";
  const url = URL.parse(address);
  if (!url || !/^https?:\/\/[^/\\\s]/i.test(address) || /[\s\\]/.test(address))
    return "Enter a web address starting with https:// or http://.";
  if (url.username || url.password)
    return "Remove the username and password from the address.";
}
