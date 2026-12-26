import type { App } from "./types.ts";

/** An image of SnakeDen, wherever it comes from. */
const isOurs = (image: string) =>
  /(^|\/)snakeden[:@]/.test(image) && !image.includes("$");
export const denImageOf = (app: App | undefined): string | undefined =>
  app?.services.find(({ image }) => isOurs(image))?.image;
