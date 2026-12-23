import {
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { layoutOf } from "../apps/layout.ts";
import { Volumes } from "../apps/volumes.ts";
import { ownMachineFile } from "../note-for-den.ts";
import type { Run } from "../run.ts";
import { isKeyPair, type KeyPair, newKeyPair } from "../seal.ts";
import { type State, type Store, writeSafely } from "../store.ts";
import type { Step } from "./steps.ts";

const keyFile = "den-key.json";

export type OwnDenOptions = {
  run: Run;
  /** The folder of the agent. */
  root: string;
  store: Store;
  service: { stop(): Promise<void> };
  /** The folder of the den in the config repo. */
  app: string;
  /** With https:// */
  url: string;
  machine: string;
  name: string;
  /** The user in the image of the den. */
  denUser?: number;
};

/**
 * Makes this machine and the den on it know each other before the den has ever run. Setup makes both
 * pairs of keys, so nobody has to paste a command.
 */
export function ownDenStep(options: OwnDenOptions): Step {
  const { run, root, store, service, app, url, machine, name } = options;
  const { denUser = 1000 } = options;
  const { data } = layoutOf(root).app(app);
  return {
    title: "Introduce this machine to its den",
    async needed() {
      const state = readState(store);
      const den = readKeys(data);
      const isOwn =
        state?.machineId === machine &&
        state.given === url &&
        state.denKey === den?.publicKey;
      // The den takes the note away when it has read it.
      const isKnown =
        hasNote(data) || existsSync(join(data, "snakeden.sqlite"));
      return isOwn && isKnown ? [] : ["Introduce this machine to its den"];
    },
    async apply() {
      // It would go on with other keys.
      await service.stop();
      await new Volumes(run).create(data);
      if (statSync(data).uid !== denUser) chownSync(data, denUser, denUser);
      let den = readKeys(data);
      if (!den) {
        den = newKeyPair();
        writeFor(denUser, join(data, keyFile), JSON.stringify(den));
      }
      const state = readState(store);
      // The same ones after an interruption.
      const keys =
        state?.machineId === machine && state.denKey === den.publicKey
          ? state.keys
          : store.keysFor(`own den ${den.publicKey}`);
      const { publicKey } = keys;
      writeFor(
        denUser,
        join(data, ownMachineFile),
        JSON.stringify({ id: machine, name, publicKey }),
      );
      // At last, because it says that all of this is done.
      store.save({
        ...{ addresses: [url], given: url, machineId: machine },
        ...{ denKey: den.publicKey, keys },
      });
    },
  };
}

/** Whether the den of this machine is on the machine itself, but was never installed. */
export function isDenMissing(root: string, app: string, state: State): boolean {
  const { data, folder } = layoutOf(root).app(app);
  return readKeys(data)?.publicKey === state.denKey && !existsSync(folder);
}

/** Whether the den has yet to read who this machine is. */
export const hasNote = (data: string) => existsSync(join(data, ownMachineFile));

function writeFor(user: number, path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeSafely(path, `${text}\n`);
  chownSync(path, user, user);
}

/** Damaged keys are none, because they get replaced anyway. */
export function readState(store: Store): State | undefined {
  try {
    return store.read();
  } catch {
    return undefined;
  }
}

function readKeys(data: string): KeyPair | undefined {
  try {
    const { publicKey, privateKey } = JSON.parse(
      readFileSync(join(data, keyFile), "utf8"),
    ) as KeyPair;
    return isKeyPair({ publicKey, privateKey })
      ? { publicKey, privateKey }
      : undefined;
  } catch {
    return undefined;
  }
}
