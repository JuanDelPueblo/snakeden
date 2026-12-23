import { hostname } from "node:os";
import { denAddress } from "../agent/address.ts";
import { hashOf, type KeyAnswer, newKey } from "../core/key-text.ts";
import { CommandProblem, DenClient, exits } from "./den-client.ts";
import type { Logins } from "./logins.ts";
import type { Options, Terminal } from "./options.ts";

const pollMs = 2000;

/** Takes "den.example.com" too. */
export function readAddress(given: string): string {
  const address = denAddress(
    /^https?:\/\//i.test(given) ? given : `https://${given}`,
  );
  if (address) return address;
  throw new CommandProblem(
    "The address must start with https:// and have nothing after the name, for example https://den.example.com.",
    exits.wrongCommand,
  );
}

/**
 * Makes a key, and waits until somebody has allowed it in the app. The key itself first leaves this
 * computer when it is used, and only goes to this one den.
 */
export async function logIn(
  {
    logins,
    terminal,
    json,
  }: Pick<Options, "terminal" | "json"> & {
    logins: Logins;
  },
  given: string,
  name = hostname().split(".")[0]!,
  waitMs = pollMs,
): Promise<number> {
  const address = readAddress(given);
  const key = newKey();
  const client = new DenClient(address, key);
  const { code, expiresAt } = await client.post<{
    code: string;
    expiresAt: string;
  }>("/api/keys/ask", { name, hash: hashOf(key) });
  const page = `${address}/settings/command-line?code=${code}`;
  terminal.error(`Open this page in a browser:

  ${page}

Allow it only if the page shows this code: ${code}
Waiting until you do. The code ends in 10 minutes.`);

  let before: Extract<KeyAnswer, { state: "ready" }> | undefined;
  while (!before) {
    const answer = await askForKey(client, terminal);
    if (answer?.state === "ready") before = answer;
    else if (answer?.state === "refused") {
      throw new CommandProblem("Somebody has refused it.", exits.notAllowed);
    } else if (
      answer?.state === "unknown" ||
      Date.now() > Date.parse(expiresAt) + 60_000
    ) {
      throw new CommandProblem("The code has ended. Run the command again.");
    } else await Bun.sleep(waitMs);
  }

  const last = logins.list().find((one) => one.address === address);
  logins.add({ address, key });
  // The new key takes its place, and nobody should have to clean up.
  if (last) await endKey(last.address, last.key).catch(() => {});
  const { rights } = before;
  if (json) terminal.out(JSON.stringify({ den: address, ...before }));
  else {
    terminal.out(
      rights === "look"
        ? `Logged in. This computer can look at ${address}, and change nothing.`
        : `Logged in. This computer can look at ${address} and make changes.`,
    );
  }
  return 0;
}

/** The den can be away for a moment while somebody reads its page. */
async function askForKey(client: DenClient, terminal: Terminal) {
  try {
    return await client.get<KeyAnswer>("/api/keys/own");
  } catch (error) {
    const isAway =
      error instanceof CommandProblem && error.exitCode === exits.noAnswer;
    if (!isAway) throw error;
    terminal.error("The den doesn't answer. Waiting for it.");
    return undefined;
  }
}

const endKey = (address: string, key: string) =>
  new DenClient(address, key).post("/api/keys/end");

/** Removes the key here and in the den. */
export async function logOut(
  {
    logins,
    terminal,
    json,
  }: Pick<Options, "terminal" | "json"> & {
    logins: Logins;
  },
  { address, key }: { address: string; key: string },
): Promise<number> {
  const isEnded = await endKey(address, key).then(
    () => true,
    () => false,
  );
  logins.remove(address);
  if (json) terminal.out(JSON.stringify({ den: address, ended: isEnded }));
  else {
    terminal.out(
      isEnded
        ? `Logged out of ${address}.`
        : `This computer has forgotten its key, but ${address} doesn't answer. Remove the key there too, under Settings, Command line.`,
    );
  }
  return isEnded ? 0 : exits.failed;
}
