import { AsyncLocalStorage } from "node:async_hooks";

/** The computer whose command line has asked for what is being done now. Nothing for the app itself. */
export const asker = new AsyncLocalStorage<string>();
