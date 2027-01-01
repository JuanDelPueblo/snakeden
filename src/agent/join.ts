import { denAddress } from "./address.ts";
import { type Line, LineProblem, openLine } from "./connection.ts";
import { dataFolder, type State, type Store } from "./store.ts";
import { AgentProblem } from "./system.ts";

/** The command was wrong. */
export class Usage extends Error {}

export type JoinOptions = {
  store: Store;
  /** Called when the den has accepted this machine, before the service starts. */
  beforeStart?(): void;
  /** Where to look when the service doesn't connect. */
  logCommand?: string;
  service: {
    stop(): Promise<void>;
    restart(): Promise<void>;
    /** Puts the program in its place and starts it. */
    install(): Promise<void>;
    isConnected(): Promise<boolean>;
  };
};

/**
 * Joins a den, also when this machine is or was in one. Until the den accepts it, nothing changes for the
 * installation from before. Returns the exit code.
 */
export async function join(
  address: string,
  secret: string,
  {
    store,
    service,
    beforeStart,
    logCommand = '"journalctl -u snakeden-agent"',
  }: JoinOptions,
): Promise<number> {
  const given = denAddress(address);
  if (!given) {
    throw new Usage(
      "The address must start with https:// and have nothing after the name, for example https://den.example.com.",
    );
  }
  const [, key, denKey] =
    /^([\w-]{43})\.([\w-]{43})$/.exec(secret) ?? ([] as undefined[]);
  if (!key || !denKey) {
    throw new Usage(
      'The key isn\'t complete. Copy the whole command from "Add machine" again.',
    );
  }

  const keys = store.keysFor(key);
  console.log(`Connecting to ${given}`);
  let line: Line;
  try {
    line = await openLine({
      address: given,
      greeting: { kind: "join", key, keys, denKey },
      receive() {},
    });
  } catch (error) {
    if (error instanceof LineProblem && error.refused) {
      throw new AgentProblem(`The den refused this machine: ${error.message}`);
    }
    throw error;
  }

  const told = denAddress(line.url);
  const before = readBefore(store);
  // One from an earlier time would otherwise go on with its old keys.
  await service.stop();
  try {
    store.save({
      addresses: [...new Set([told ?? given, given])],
      given,
      machineId: line.machineId,
      denKey,
      keys,
    });
  } catch (error) {
    // For example a full disk. What was here before goes on.
    line.close("Couldn't save the keys.");
    if (before) await service.restart();
    throw error;
  }
  // The service may only connect afterwards, because the den accepts one line for each machine.
  line.close("Joined.");
  beforeStart?.();
  await service.install();
  if (await service.isConnected()) {
    console.log("Joined. This machine is connected.");
    return 0;
  }
  console.error(
    `Joined, but the service hasn't connected yet. See ${logCommand}.`,
  );
  return 1;
}

/**
 * Starts the service on a machine that was installed anew and got the keys of its installation from before.
 * The den sees the same machine again. Returns the exit code.
 */
export async function joinAgain({
  store,
  service,
  hasKeyForSecrets,
  logCommand = '"journalctl -u snakeden-agent"',
}: Pick<JoinOptions, "store" | "service" | "logCommand"> & {
  hasKeyForSecrets(): boolean;
}): Promise<number> {
  if (!store.read()) {
    throw new AgentProblem(
      `Copy state.json and age.key of the old installation to ${dataFolder} first.`,
    );
  }
  if (!hasKeyForSecrets()) {
    throw new AgentProblem(
      `Copy age.key of the old installation to ${dataFolder} first. This key opens the secrets of this machine.`,
    );
  }
  await service.install();
  if (await service.isConnected()) {
    console.log("This machine is connected again.");
    return 0;
  }
  console.error(`The service hasn't connected yet. See ${logCommand}.`);
  return 1;
}

/** The installation from before. Damaged keys are none, because they get replaced anyway. */
function readBefore(store: Store): State | undefined {
  try {
    return store.read();
  } catch {
    return undefined;
  }
}
