/** Puts machines that join into the system that runs the apps, and takes them out again. */
export interface AppsHost {
  /** Why a machine that joins now couldn't run apps, and what to do about it. Undefined when it can. */
  problem(): Promise<string | undefined>;
  /**
   * Prepares a place for the machine, which proves itself with `publicKey`, and answers with what the
   * program on it needs to connect. Called again for the same machine, it takes the new key. Throws a
   * `Problem` when that isn't possible.
   */
  prepare(server: string, publicKey: string): Promise<AppsAccess>;
  /** The version of the system itself. Throws a `Problem` when it doesn't answer. */
  version(): Promise<string>;
  /** "stays" when there is one of that name that wasn't made here. */
  remove(server: string): Promise<"gone" | "stays">;
}

/** The same as `KomodoAccess` in the protocol of the helper. */
export type AppsAccess = {
  coreUrl: string;
  version: string;
  server: string;
  corePublicKey: string;
};
