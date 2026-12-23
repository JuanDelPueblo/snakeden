import {
  askGithub,
  findReadFault,
  findWriteFault,
  githubHosts,
  type Hosts,
  readTokenPage,
  type TokenFault,
  Unreachable,
  writeTokenPage,
} from "../../config/github-token.ts";
import {
  type ConnectionDetails,
  type ConnectionFact,
  Problem,
} from "../../core/drivers.ts";
import { type Client, requestProblem, silence } from "./api.ts";

export const purpose = "New versions, and the settings of your apps";

const silent = `${silence.problem} ${silence.advice}`;

/** The page of the connection to GitHub. */
export function githubDetails({
  repo,
  client,
  forMachines,
  hosts = githubHosts,
  onNewMachinesToken,
  readSoon,
}: {
  repo: string;
  client: Client;
  forMachines?: Client;
  /** Only tests change them. */
  hosts?: Hosts;
  /** Gives the machines another token right now. */
  onNewMachinesToken?: (token: string) => void;
  /** Looks at GitHub again, so that a connection that works again is seen at once. */
  readSoon: () => void;
}): ConnectionDetails {
  let account: string | undefined;
  /** Those that were good, by name. Until the den restarts with them, only Git has them. */
  const accepted = new Map<string, string>();
  async function readAccount(): Promise<string | undefined> {
    const token = client.token();
    account ??= await askGithub({ token, hosts }, "/user").then(
      ({ status, body }) =>
        status === 200 && typeof body.login === "string"
          ? body.login
          : undefined,
      () => undefined,
    );
    return account;
  }
  const endOf = (one: Client | undefined) => {
    const endsAt = one?.tokenEnd();
    return endsAt ? { endsAt } : {};
  };

  return {
    without: "No new versions, and no changes to apps or machines from here.",
    link: { label: "Open GitHub", url: `${hosts.git}/${repo}` },

    async read() {
      const login = await readAccount();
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
            ...{ name: "GITHUB_TOKEN", ...endOf(client) },
            about: "Reads and changes the repository",
            newAt: { label: "Create token", url: writeTokenPage(repo) },
          },
          ...(forMachines
            ? [
                {
                  ...{ name: "GITHUB_MACHINES_TOKEN", ...endOf(forMachines) },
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
        if (forMachines) {
          await forMachines.get("").catch((error: unknown) => {
            throw forMachinesProblem(error, repo);
          });
        }
      } catch (error) {
        throw requestProblem(error, repo);
      }
      readSoon();
    },

    async tryToken(name, value) {
      const isForMachines = name === "GITHUB_MACHINES_TOKEN";
      const own = isForMachines ? forMachines : client;
      const other = isForMachines ? client : forMachines;
      if (!own || (!isForMachines && name !== "GITHUB_TOKEN")) {
        throw new Problem(`SnakeDen doesn't use ${name}.`, 404);
      }
      if (value === own.token()) {
        throw new Problem(`SnakeDen uses this token already.`, 409);
      }
      // The den wouldn't start with the same one twice.
      const otherName = isForMachines
        ? "GITHUB_TOKEN"
        : "GITHUB_MACHINES_TOKEN";
      if ([other?.token(), accepted.get(otherName)].includes(value)) {
        throw new Problem(
          `${otherName} is the same token. Create another one.`,
          409,
        );
      }
      const findFault = (token: string) =>
        (isForMachines ? findReadFault : findWriteFault)({
          ...{ name: repo, token, hosts },
        });
      let before: TokenFault | undefined;
      try {
        const fault = await findFault(value);
        if (fault) throw new Problem(wordsFor(fault, repo), 422);
        before = await findFault(own.token());
      } catch (error) {
        if (error instanceof Unreachable) throw new Problem(silent, 502);
        throw error;
      }
      accepted.set(name, value);
      // The old one saves the new one as long as it can.
      if (!before || !["refused", "unseen", "lacks"].includes(before.kind)) {
        return;
      }
      own.useToken(value);
      if (isForMachines) onNewMachinesToken?.(value);
      account = undefined;
      readSoon();
    },
  };
}

function forMachinesProblem(error: unknown, repo: string): unknown {
  const { status } = error as { status?: number };
  if (status !== 401 && status !== 404) return error;
  return new Problem(
    status === 401
      ? "GitHub refuses GITHUB_MACHINES_TOKEN. Replace it."
      : `GITHUB_MACHINES_TOKEN can't see ${repo}. Replace it.`,
  );
}

function wordsFor(fault: TokenFault, repo: string): string {
  switch (fault.kind) {
    case "refused":
      return "GitHub doesn't accept this token. Copy it again, or create a new one.";
    case "unseen":
      return `This token doesn't see ${repo}. Choose the repository for the token on GitHub, and try again.`;
    case "archived":
      return `${repo} is archived, so nothing can be saved there. Unarchive it on GitHub.`;
    case "lacks":
      return `This token lacks a permission for ${repo}: ${fault.rights.join(", ")}. Add it on GitHub, and try again.`;
    case "can-write":
      return `This token can also change ${repo}. Every machine gets it, so give it only the permission Contents (read).`;
    case "status":
      return fault.status === 0
        ? silent
        : `GitHub answered with ${fault.status}. Try again in a few minutes.`;
  }
}
