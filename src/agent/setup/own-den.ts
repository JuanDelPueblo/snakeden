import {
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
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
  /** Gets a way to undo what this step changed, in case setup stops before this machine is set up. */
  onApply?: (undo: () => void) => void;
};

/**
 * Makes this machine and the den on it know each other before the den has ever run. Setup makes both
 * pairs of keys, so nobody has to paste a command.
 */
export function ownDenStep(options: OwnDenOptions): Step {
  const { run, root, store, service, app, url, machine, name, onApply } =
    options;
  const { denUser = 1000 } = options;
  const { data } = layoutOf(root).app(app);
  const paths = [
    join(data, keyFile),
    join(data, ownMachineFile),
    join(root, "state.json"),
    join(root, "state.copy.json"),
    join(root, "pending.json"),
  ];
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
      const saved = onApply ? rememberFiles(paths) : undefined;
      try {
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
        if (saved) {
          saved.wrote();
          onApply?.(() => saved.undo());
        }
      } catch (error) {
        if (saved) {
          saved.wrote();
          saved.undo();
        }
        throw error;
      }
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

type SavedFile = {
  path: string;
  before?: string;
  after?: string;
  mode: number;
  owner?: { uid: number; gid: number };
};

/** Lets setup take back what a step wrote, unless something else changed that file since. */
function rememberFiles(paths: string[]): {
  wrote: () => void;
  undo: () => void;
} {
  const files: SavedFile[] = paths.map((path) => {
    if (!existsSync(path)) return { path, mode: 0o600 };
    const { uid, gid, mode } = statSync(path);
    return {
      path,
      before: readFileSync(path, "utf8"),
      mode: mode & 0o777,
      owner: { uid, gid },
    };
  });
  return {
    wrote() {
      for (const file of files) {
        file.after = existsSync(file.path)
          ? readFileSync(file.path, "utf8")
          : undefined;
      }
    },
    undo() {
      for (const file of files) {
        const now = existsSync(file.path)
          ? readFileSync(file.path, "utf8")
          : undefined;
        if (now !== file.after || now === file.before) continue;
        if (file.before === undefined) rmSync(file.path, { force: true });
        else {
          writeSafely(file.path, file.before, file.mode);
          if (file.owner) chownSync(file.path, file.owner.uid, file.owner.gid);
        }
      }
    },
  };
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
