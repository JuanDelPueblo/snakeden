import { createHash, generateKeyPairSync } from "node:crypto";

/**
 * The one secret of a home den. The machines know it by the public half, and the main den by the hash of
 * a token that follows from the private one. The main den makes it and keeps neither.
 */
export type HomeKey = { publicKey: string; privateKey: string };

export function newHomeKey(): HomeKey {
  const { x, d } = generateKeyPairSync("ed25519").privateKey.export({
    format: "jwk",
  });
  return { publicKey: x!, privateKey: d! };
}

/** As it stands in `HOME_DEN_KEY`. */
export const writeHomeKey = ({ publicKey, privateKey }: HomeKey) =>
  `${publicKey}.${privateKey}`;
export function readHomeKey(text: string): HomeKey | undefined {
  const [, publicKey, privateKey] =
    /^([\w-]{43})\.([\w-]{43})$/.exec(text.trim()) ?? [];
  return publicKey && privateKey ? { publicKey, privateKey } : undefined;
}

export const tokenOf = ({ privateKey }: HomeKey): string =>
  `home_${hash(`home den token v1\n${privateKey}`)}`;
export const tokenHash = (token: string): string => hash(token);

const hash = (text: string) =>
  createHash("sha256").update(text).digest("base64url");
