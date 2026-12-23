import {
  type ConnectionDetails,
  type ConnectionFact,
  Problem,
} from "../../core/drivers.ts";
import { within } from "../../core/within.ts";
import { certificateProblem } from "../certificates.ts";

export const purpose = "Messages from your apps";

/** Where people choose the topics. */
export const topicSettings = {
  label: "Change topics",
  url: "/settings#topics",
};

const patienceMs = 15_000;
const rememberMs = 60_000;
/** A page doesn't wait longer for what is only nice to know. */
const soonMs = 1000;

type Account = { username?: string; endsAt?: string };

/**
 * The page of the connection to ntfy. It only ever asks the address from the settings, and doesn't follow
 * it anywhere else, because each request has the token in it.
 */
export function ntfyDetails({
  url,
  token,
  topics,
  words,
  onTokenEnd = () => {},
}: {
  url: string;
  token: string;
  /** Those that the token can read. */
  topics: () => string[];
  words: { silent: string; refusal: (status: number) => Problem };
  /** Hears when the token ends, once that is known. */
  onTokenEnd?: (endsAt: string | undefined) => void;
}): ConnectionDetails {
  const address = url.replace(/\/+$/, "");
  let known: { at: number; account: Account } | undefined;
  let asking: Promise<Account> | undefined;

  async function ask(path: string, token: string): Promise<Response> {
    try {
      return await fetch(`${address}/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(patienceMs),
      });
    } catch (error) {
      const { code } = error as { code?: unknown };
      throw new Problem(certificateProblem("ntfy", code) ?? words.silent);
    }
  }

  /** What is known soon. The next one to ask gets the rest. */
  async function readAccount(): Promise<Account> {
    if (known && Date.now() - known.at < rememberMs) return known.account;
    asking ??= askAccount()
      .catch((): Account => known?.account ?? {})
      .then((account) => {
        known = { at: Date.now(), account };
        asking = undefined;
        onTokenEnd(account.endsAt);
        return account;
      });
    return (await within(soonMs, asking)) ?? known?.account ?? {};
  }

  async function askAccount(): Promise<Account> {
    const response = await ask("v1/account", token);
    const answer = response.ok
      ? ((await response.json().catch(() => ({}))) as {
          username?: unknown;
          tokens?: { token?: unknown; expires?: unknown }[];
        })
      : {};
    const own = Array.isArray(answer.tokens)
      ? answer.tokens.find((one) => one?.token === token)
      : undefined;
    const end = Number(own?.expires ?? 0);
    return {
      ...(typeof answer.username === "string" &&
        answer.username !== "*" && { username: answer.username }),
      // ntfy says 0 for one that doesn't end.
      ...(end > 0 && { endsAt: new Date(end * 1000).toISOString() }),
    };
  }

  /** Throws a `Problem` when this token can't read every topic. */
  async function check(token: string, isNew: boolean): Promise<void> {
    const wanted = topics();
    for (const topic of wanted) {
      const response = await ask(`${encodeURIComponent(topic)}/auth`, token);
      const { ok, status } = response;
      const answer = (await response.json().catch(() => undefined)) as unknown;
      if (ok && Object(answer).success !== true) {
        throw new Problem("Something else than ntfy answers at NTFY_URL.");
      }
      if (ok) continue;
      if (status === 401 && isNew) {
        throw new Problem(
          "ntfy doesn't accept this token. Copy it again, or create a new one.",
          422,
        );
      }
      if (status === 403) {
        throw new Problem(
          `${isNew ? "This token" : "NTFY_TOKEN"} can't read ${topic}. Let its user read the topic in ntfy.`,
          422,
        );
      }
      throw words.refusal(status);
    }
    if (wanted.length > 0) return;
    const { ok, status } = await ask("v1/account", token);
    if (!ok) throw words.refusal(status);
  }

  return {
    without: "No messages from your apps. ntfy keeps them for some hours.",
    link: { label: "Open ntfy", url: address },
    settings: topicSettings,

    async read() {
      const { username, endsAt } = await readAccount();
      const names = topics();
      const facts: ConnectionFact[] = [
        { name: "Address", value: address.replace(/^https?:\/\//, "") },
        ...(username ? [{ name: "User", value: username }] : []),
        ...(names.length > 0
          ? [{ name: "Topics", value: names.join(", ") }]
          : []),
      ];
      return {
        facts,
        tokens: [
          {
            ...{ name: "NTFY_TOKEN", about: "Reads the topics" },
            ...(endsAt && { endsAt }),
            newAt: { label: "Create token", url: `${address}/account` },
          },
        ],
      };
    },

    test: () => check(token, false),

    async tryTokens(tokens) {
      for (const { name, value } of tokens) {
        if (name !== "NTFY_TOKEN") {
          throw new Problem(`SnakeDen doesn't use ${name}.`, 404);
        }
        if (value === token) {
          throw new Problem("SnakeDen uses this token already.", 409);
        }
        await check(value, true);
      }
      // Saving doesn't need ntfy, so the old one stays until the restart.
      return { toSave: tokens, saved() {} };
    },
  };
}
