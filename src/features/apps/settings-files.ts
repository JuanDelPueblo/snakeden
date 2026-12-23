/** What the files of an app are, by their names. The page and the den have to agree on that. */

/** The Compose file has a form and checks of its own. The others are only text. */
export const isCompose = ({ file }: { file: string }) =>
  file.endsWith("/compose.yaml");

/** Has the names of the secrets, and their values encrypted. */
export const isValues = (file: string) => file.endsWith("/secrets.env");
/** Nobody can read or write these without the key of the machine. */
export const isEncrypted = (file: string) =>
  isValues(file) || /\/secrets\/[^/]+$/.test(file);

/** Those that SnakeDen gives a meaning to, in the order in which they are shown. */
export const ownFiles = ["compose.yaml", "app.toml", "traefik.yaml"];
export function placeOf(file: string): number {
  const place = ownFiles.findIndex((name) => file.endsWith(`/${name}`));
  return place < 0 ? ownFiles.length : place;
}
