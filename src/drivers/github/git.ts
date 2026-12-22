import { type FileInGit, Problem } from "../../core/drivers.ts";
import { type Client, RequestError } from "./api.ts";

/** Longer files aren't written by people. */
const mostBytes = 200_000;
/** GitHub looks for passwords in what it gets, and calls that a rule too. */
const secretFound = /secret detected|push protection/i;
const rules =
  /protected (branch|ref)|rule violation|pull request|approving review|status check|signed commit|verified signature|not permitted to push|not authorized to push/i;

export function placeOf(file: string): { branch: string; path: string } {
  // A branch can't have a colon in its name.
  const [, branch = "", path = ""] = /@([^:]*):(.*)$/s.exec(file) ?? [];
  return { branch, path };
}

/** Undefined when GitHub answers "Not found", which can also mean that it hides the repository. */
export async function readText(
  client: Client,
  file: string,
): Promise<FileInGit | undefined> {
  const { path, branch } = placeOf(file);
  const answer = await client.content(path, branch).catch((error: unknown) => {
    if (error instanceof RequestError && error.status === 404) return undefined;
    throw error;
  });
  if (!answer) return undefined;
  // GitHub answers with a list for a folder.
  if (
    Array.isArray(answer) ||
    answer.type === "symlink" ||
    answer.type === "submodule"
  ) {
    throw new Problem(`${path} isn't a normal file.`, 409);
  }
  const bytes = Buffer.from(answer.content ?? "", "base64");
  if (answer.encoding !== "base64" || bytes.length > mostBytes) {
    throw new Problem(`${path} is too large to change here.`, 409);
  }
  let text: string;
  try {
    // What isn't text would come back damaged, and so would a mark at the start of the file.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }) //
      .decode(bytes);
  } catch {
    throw new Problem(`${path} isn't a text file.`, 409);
  }
  return { file, version: answer.sha, text };
}

/** GitHub may refuse a change with any of these, and says only in the text what it is about. */
export const isRefusal = (error: RequestError) =>
  !error.isRateLimit && [403, 409, 422].includes(error.status!);

/** Undefined when it wasn't a rule of the repository that stood in the way. `what` is in the plural. */
export function ruleProblem(
  error: RequestError,
  branch: string,
  what: string,
): Problem | undefined {
  if (!isRefusal(error)) return undefined;
  if (secretFound.test(error.message)) {
    return new Problem(
      `GitHub found a password or key in ${what} and refused them. Keep it in Komodo and write only its name into the file, such as \${NAME}.`,
      409,
      { cause: error },
    );
  }
  if (rules.test(error.message)) {
    return new Problem(
      `The rules of the repository don't let SnakeDen change the branch ${branch}. Allow it on GitHub for the owner of the token, or make the change there.`,
      409,
      { cause: error },
    );
  }
  return undefined;
}

/** Tells whether a commit is another one or builds on it. */
export function commitOrder(client: Client) {
  /** Those that do, because the same question comes every few seconds. */
  const known = new Set<string>();
  return async (own: string, commit: string): Promise<boolean> => {
    if (![own, commit].every((id) => /^[0-9a-f]{7,}$/.test(id))) return false;
    if (own.startsWith(commit)) return true;
    const key = `${own} ${commit}`;
    if (known.has(key)) return true;
    // Another commit may have followed at once. GitHub knows whether it builds on this one.
    const { status } = await client
      .get<{ status?: string }>(`/compare/${own}...${commit}`)
      .catch((error: unknown) => {
        // GitHub doesn't know the commit, or finds several that begin like this.
        const isUnknown =
          error instanceof RequestError && [404, 422].includes(error.status!);
        if (isUnknown) return { status: undefined };
        throw error;
      });
    if (status !== "ahead" && status !== "identical") return false;
    known.add(key);
    return true;
  };
}
