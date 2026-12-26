import type { SharedKey } from "../../core/keys.ts";
import type { LoginSecret } from "../../core/login-secret.ts";
import type { SharedPasskey } from "../../core/passkeys.ts";
import type { TrustedMachine } from "../../core/machine-care.ts";
import type { HomeLayout } from "../../core/types.ts";
import type { SharedPush } from "../notifications/notifications.ts";

/**
 * What the main den gives to the home den, all at once and again at each change. The home den is updated
 * after the main one, so a part can be missing, and it ignores what it doesn't know.
 */
export type SharedWithHome = {
  login: LoginSecret;
  push: SharedPush;
  /** For the command line. */
  keys: SharedKey[];
  /** Missing from a main den before it had them. */
  passkeys?: SharedPasskey[];
  /** Those that the home den can use. */
  machines: TrustedMachine[];
  /** The config repo, as "owner/name". */
  repo?: string;
  /** The machine that the main den runs on, for people. */
  mainMachine?: string;
  /** The name that Home greets. */
  name?: string;
  /** The shared Home layout. Missing from a main den before it sent one, and then it's the initial layout. */
  home?: HomeLayout;
};

export const sharedPath = "/api/home-den/shared";
/** The main den says exactly this to a home den that was removed. Nothing in between could say it. */
export const unknownHome = "The main den doesn't know this home den.";
export const alivePath = "/api/home-den/alive";
/** How often the home den says that it's there. */
export const aliveMs = 20_000;

/** What the main den knows for good about its home den. */
export type SavedHome = {
  /** "<machine id>/<app name>" */
  appId: string;
  machineId: string;
  url: string;
  publicKey: string;
  tokenHash: string;
  /** The `loginMark` of the time when it was added. With another login, nobody trusts it anymore. */
  login: string;
  /** Whether it has ever asked for something. */
  hasAnswered?: boolean;
  /** Set once the keys that it had are worth nothing anymore, although it's still in the list. */
  isLockedOut?: boolean;
  /** The machines that it can't use. All others are fine, also those that join later. */
  without: string[];
};
