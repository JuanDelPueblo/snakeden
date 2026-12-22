/** Puts machines that join into the system that runs the apps, and takes them out again. */
export interface AppsHost {
  /** Why a machine that joins now couldn't run apps, and what to do about it. Undefined when it can. */
  problem(): Promise<string | undefined>;
  /**
   * Prepares a place for the machine and answers with what the program on it needs to connect. Throws a
   * `Problem` when that isn't possible.
   */
  prepare(server: string): Promise<AppsAccess>;
  /** Nothing happens when it isn't there. */
  remove(server: string): Promise<void>;
}

/** The same as `KomodoAccess` in the protocol of the helper. */
export type AppsAccess = {
  coreUrl: string;
  version: string;
  server: string;
  corePublicKey?: string;
  onboardingKey?: string;
};
