import {
  askGithub,
  findReadFault,
  findWriteFault,
  githubHosts,
  type Hosts,
  isUseless,
  readTokenPage,
  type TokenFault,
  Unreachable,
  writeRight,
  writeTokenPage,
} from "../../config/github-token.ts";
import {
  type ConnectionDetails,
  type ConnectionFact,
  type NewToken,
  Problem,
} from "../../core/drivers.ts";
import { within } from "../../core/within.ts";
import { type Client, requestProblem, silence } from "./api.ts";

export const purpose = "The settings of your apps and machines";

/** New versions come from the registries, but installing one changes the repository. */
export const withoutGithub =
  "No changes to apps or machines from here. SnakeDen still finds new versions, but can't install them.";

const silent = `${silence.problem} ${silence.advice}`;
/** A page doesn't wait longer for what is only nice to know. */
const patienceMs = 1000;
const askAgainMs = 60_000;

/** The names of the variables, which are also those of the secrets. */
const writer = "GITHUB_TOKEN";
const reader = "GITHUB_MACHINES_TOKEN";

/** The page of the connection to GitHub. */
export function githubDetails({
  repo,
  client,
  forMachines,
  hosts = githubHosts,
  unsaved,
  onNewMachinesToken,
  lookAtMachinesToken,
  readSoon,
}: {
  repo: string;
  client: Client;
  forMachines?: Client;
  /** Only tests change them. */
  hosts?: Hosts;
  /** What is in use here by name, while a den that starts would have a token that is worth nothing. */
  unsaved: Map<string, string>;
  /** Gives the machines another token right now. */
  onNewMachinesToken?: (token: string) => void;
  /** Asks GitHub about the token of the machines. Resolves to what is wrong with it. */
  lookAtMachinesToken: () => Promise<string | undefined>;
  /** Looks at GitHub again, so that a connection that works again is seen at once. */
  readSoon: () => void;
}): ConnectionDetails {
  let account: { login?: string; at: number } | undefined;
  let asking: Promise<string | undefined> | undefined;
  /** The name of the account, if GitHub says it soon. Otherwise the next one to ask gets it. */
  async function readLogin(): Promise<string | undefined> {
    const isKnown =
      account?.login || (account && Date.now() - account.at < askAgainMs);
    if (isKnown) return account?.login;
    asking ??= askGithub({ token: client.token(), hosts }, "/user")
      .then(({ status, body }) =>
        status === 200 && typeof body.login === "string"
          ? body.login
          : undefined,
      )
      .catch(() => undefined)
      .then((login) => {
        account = { at: Date.now(), ...(login && { login }) };
        asking = undefined;
        return login;
      });
    return await within(patienceMs, asking);
  }

  const own = new Map<string, Client>([
    [writer, client],
    ...(forMachines ? [[reader, forMachines] as const] : []),
  ]);
  /** What a den that starts now would use, by name. Git may have others that no machine has installed. */
  const saved = new Map([...own].map(([name, one]) => [name, one.token()]));
  /** Those that were of no use at the last try. */
  let useless = new Set<string>();

  const findFault = (name: string, token: string) =>
    (name === reader ? findReadFault : findWriteFault)({
      ...{ name: repo, token, hosts },
    });
  const aboutToken = (name: string) => {
    const endsAt = own.get(name)?.tokenEnd();
    return {
      ...{ name, ...(endsAt && { endsAt }) },
      ...((own.get(name)?.isRefused() || useless.has(name)) && {
        isRefused: true,
      }),
      ...(unsaved.has(name) && { isUnsaved: true }),
    };
  };

  /** All of it is tested before anything changes. */
  async function check(given: Map<string, string>) {
    for (const [name, value] of given) {
      if (!own.has(name)) {
        throw new Problem(`SnakeDen doesn't use ${name}.`, 404);
      }
      if (value === own.get(name)!.token() && value === saved.get(name)) {
        throw new Problem(`SnakeDen uses this ${name} already.`, 409);
      }
    }
    // The den wouldn't start with the same one twice.
    const next = (name: string) =>
      given.get(name) ?? unsaved.get(name) ?? saved.get(name);
    if (next(writer) === next(reader)) {
      throw new Problem(
        `${writer} and ${reader} can't be the same token. Create another one.`,
        409,
      );
    }
    for (const [name, value] of given) {
      const fault = await findFault(name, value);
      if (fault) throw new Problem(wordsFor(fault, repo, name), 422);
    }
    const found = new Set<string>();
    for (const [name, one] of own) {
      if (isUseless(await findFault(name, one.token()))) found.add(name);
    }
    useless = found;
    // The den saves with the one, and the machine reads Git with the other to encrypt and to restart.
    const missing = [...found].find((name) => !given.has(name));
    if (missing) {
      throw new Problem(
        `${missing} doesn't work anymore. Enter a new one for it as well.`,
        409,
      );
    }
  }

  return {
    without: withoutGithub,
    link: { label: "Open GitHub", url: `${hosts.git}/${repo}` },

    async read() {
      const login = await readLogin();
      const left = client.requestsLeft();
      const facts: ConnectionFact[] = [
        { name: "Repository", value: repo },
        ...(login ? [{ name: "Account", value: login }] : []),
        ...(left
          ? [
              {
                name: "Requests left",
                value: `${left.left.toLocaleString("en")} of ${left.most.toLocaleString("en")} this hour`,
              },
            ]
          : []),
      ];
      return {
        facts,
        tokens: [
          {
            ...aboutToken(writer),
            about: "Reads and changes the repository",
            newAt: { label: "Create token", url: writeTokenPage(repo) },
          },
          ...(forMachines
            ? [
                {
                  ...aboutToken(reader),
                  about: "Lets your machines read the repository",
                  newAt: { label: "Create token", url: readTokenPage(repo) },
                },
              ]
            : []),
        ],
      };
    },

    async test() {
      try {
        await client.get("");
        readSoon();
      } catch (error) {
        throw requestProblem(error, repo);
      }
      const problem = await lookAtMachinesToken();
      if (problem) throw new Problem(problem);
    },

    async tryTokens(tokens) {
      const given = new Map(tokens.map(({ name, value }) => [name, value]));
      if (given.size === 0 && unsaved.size === 0) {
        throw new Problem("Every token is saved already.", 409);
      }
      try {
        await check(given);
      } catch (error) {
        if (error instanceof Unreachable) throw new Problem(silent, 502);
        throw error;
      }
      for (const [name, value] of given) {
        // One that still works goes on until the restart, and saves the new one.
        if (!useless.has(name) && !unsaved.has(name)) continue;
        own.get(name)!.useToken(value);
        unsaved.set(name, value);
        if (name === reader) onNewMachinesToken?.(value);
        else account = undefined;
        readSoon();
      }
      useless = new Set();
      const toSave: NewToken[] = [...new Map([...unsaved, ...given])].map(
        ([name, value]) => ({ name, value }),
      );
      return {
        toSave,
        installed() {
          for (const { name, value } of toSave) {
            saved.set(name, value);
            if (unsaved.get(name) === value) unsaved.delete(name);
          }
          readSoon();
        },
      };
    },
  };
}

/** What is wrong with the token that the machines have. Undefined when that isn't the reason. */
export function machinesTokenProblem(
  status: number | undefined,
  repo: string,
): string | undefined {
  if (status === 401 || status === 403) {
    return `GitHub refuses ${reader}, so machines get nothing new. Replace it.`;
  }
  return status === 404
    ? `${reader} can't see ${repo}, so machines get nothing new. Replace it.`
    : undefined;
}

function wordsFor(fault: TokenFault, repo: string, name: string): string {
  switch (fault.kind) {
    case "refused":
      return `GitHub doesn't accept this ${name}. Copy it again, or create a new one.`;
    case "forbidden":
      return `GitHub doesn't let this ${name} in. Look at the account and its organisation there.`;
    case "unseen":
      return `This ${name} doesn't see ${repo}. Choose the repository for the token on GitHub, and try again.`;
    case "archived":
      return `${repo} is archived, so nothing can be saved there. Unarchive it on GitHub.`;
    case "lacks":
      return `This ${name} lacks a permission for ${repo}: ${writeRight}. Add it on GitHub, and try again.`;
    case "can-write":
      return `This ${name} can also change ${repo}. Every machine gets it, so give it only the permission Contents (read).`;
    case "status":
      return fault.status === 0
        ? silent
        : `GitHub answered with ${fault.status}. Try again in a few minutes.`;
  }
}
