import type { ConnectionFact, ConnectionToken } from "../../core/drivers.ts";
import type { Link } from "../../core/types.ts";

/** Whether it worked in one hour. "unknown" stands for the time before it was there or without the den. */
export type HourState = "worked" | "failed" | "unknown";

export type Day = {
  /** The oldest first. One failure is enough for the whole hour. */
  hours: HourState[];
  failedMs: number;
  unknownMs: number;
};

export type PastEvent = {
  /** ISO date of its beginning. */
  at: string;
  text: string;
  isProblem?: boolean;
  /** Missing for something without a length, and for what still goes on. */
  lastedMs?: number;
};

/** What the page of a connection loads. The live state has the rest. */
export type ConnectionPage = {
  /** ISO date since when it is as it is now. */
  since?: string;
  link?: Link;
  settings?: Link;
  facts: ConnectionFact[];
  tokens: ConnectionToken[];
  /** Set for one that tells about itself, so there is nothing to ask. */
  isUntestable?: boolean;
  /** Set when tokens can be replaced here, with the app that has them. */
  tokenApp?: string;
  /** Why they can't, for a connection that has some. */
  tokenNote?: string;
  /** When something couldn't be saved there, unless saving has worked since. */
  refusedAt?: string;
  day: Day;
  /** 15-minute slices for the same 24 hours, oldest first. */
  daySlices?: HourState[];
  events: PastEvent[];
};
