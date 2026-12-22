import { denAddress, type Line, LineProblem, openLine } from "./connection.ts";
import {
  type DenMessage,
  type KomodoAccess,
  parseDenMessage,
} from "./protocol.ts";
import type { State, Store } from "./store.ts";
import { HelperProblem } from "./system.ts";

/** The command was wrong. */
export class Usage extends Error {}

export type JoinOptions = {
  store: Store;
  service: {
    stop(): Promise<void>;
    restart(): Promise<void>;
    /** Puts the program and the unit in their places, and starts it. */
    install(): Promise<void>;
    isConnected(): Promise<boolean>;
  };
  periphery: {
    /** Why apps can't run on this machine. */
    problem(): Promise<string | undefined>;
    /** The public half of its key, a new one with `renew`. */
    offerKey(options: { renew: boolean }): Promise<string>;
    useKey(): void;
    start(access: KomodoAccess): Promise<void>;
    remove(): Promise<void>;
  };
  /** How long the den may take to prepare the machine. */
  patienceMs?: number;
};

/**
 * Joins a den, also when this machine is or was in one. Until the den accepts it, nothing changes for the
 * installation from before. Returns the exit code.
 */
export async function join(
  address: string,
  secret: string,
  options: JoinOptions,
): Promise<number> {
  const { store, service, periphery, patienceMs = 5 * 60_000 } = options;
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

  // This machine can be a copy of another one, so nothing of an earlier joining is used again. The key of
  // Periphery comes first: when it's missing, the one-time key still counts as new.
  const renew = !store.isKnown(key);
  const offered = await periphery.offerKey({ renew });
  // The den has to know before it makes a place for the apps, or it would wait for them.
  const appsProblem = await periphery.problem();
  const peripheryKey = appsProblem === undefined ? offered : undefined;
  const keys = store.keysFor(key);
  type Joined = Extract<DenMessage, { type: "joined" }>;
  const joined = Promise.withResolvers<Joined>();
  console.log(`Connecting to ${given}`);
  let line: Line;
  try {
    line = await openLine({
      address: given,
      greeting: { kind: "join", key, keys, denKey, peripheryKey },
      receive(value) {
        const message = parseDenMessage(value);
        if (message.type === "joined") joined.resolve(message);
      },
    });
  } catch (error) {
    if (error instanceof LineProblem && error.refused) {
      throw new HelperProblem(`The den refused this machine: ${error.message}`);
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
  console.log("Joined. Waiting for the den to prepare this machine.");
  const answer = await Promise.race([
    joined.promise,
    line.closed.then((reason) => new HelperProblem(reason)),
    Bun.sleep(patienceMs).then(
      () => new HelperProblem("The den took too long."),
    ),
  ]);
  // The service may only connect afterwards, because the den accepts one line for each machine.
  line.close("Joined.");

  let complete = true;
  const failed = (problem: string) => {
    complete = false;
    console.error(problem);
  };
  const again = "Run the same command again within 30 minutes.";
  if (answer instanceof HelperProblem) {
    failed(`${answer.message} Apps can't run here yet. ${again}`);
  } else if (answer.access) {
    console.log("Starting Periphery");
    try {
      periphery.useKey();
      await periphery.start(answer.access);
    } catch (error) {
      const reason =
        error instanceof HelperProblem ? error.message : String(error);
      failed(
        `Couldn't start Periphery, so apps can't run here yet: ${reason}\n${again}`,
      );
    }
  } else if (answer.problem) {
    console.log(`Apps can't run here. ${appsProblem ?? answer.problem}`);
    // On a copy, the Periphery of the original would go on under the name of that one.
    if (before && before.machineId !== line.machineId) {
      await periphery
        .remove()
        .catch((error) => console.error("Couldn't remove Periphery:", error));
    }
  }

  await service.install();
  if (await service.isConnected()) console.log("This machine is connected.");
  else {
    failed(
      'The service hasn\'t connected yet. See "journalctl -u snakeden-helper".',
    );
  }
  return complete ? 0 : 3;
}

/** The installation from before. Damaged keys are none, because they get replaced anyway. */
function readBefore(store: Store): State | undefined {
  try {
    return store.read();
  } catch {
    return undefined;
  }
}
