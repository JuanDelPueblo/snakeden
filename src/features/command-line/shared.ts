import type { CommandKey } from "@/core/keys.ts";

/** The answer of `/api/keys`. */
export type CommandLine = {
  keys: CommandKey[];
  /** What to run on a computer that doesn't have the program yet. */
  install: string;
  /** What to run on it afterwards. */
  logIn: string;
};

/** A computer that waits until somebody confirms its code. */
export type WaitingComputer = { code: string; name: string; expiresAt: string };
