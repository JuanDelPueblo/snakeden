import { object, text } from "./shape.ts";

/** What `snakeden setup` leaves in the data folder of the den. It has nothing secret in it. */
export const ownMachineFile = "own-machine.json";

export const parseOwnMachine = object({
  /** The folder of the machine in the config repo. */
  id: text(40, /^[a-z0-9]+(-[a-z0-9]+)*$/),
  name: text(60),
  /** The half of the machine's key that others may know. */
  publicKey: text(43, /^[\w-]{43}$/),
});
export type OwnMachine = ReturnType<typeof parseOwnMachine>;
