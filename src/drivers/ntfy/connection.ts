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
  url: "/settings/notifications#topics",
};

const patienceMs = 15_000;
const rememberMs = 5 * 60_000;
/** ntfy counts requests, so it isn't asked at once again after a mistake either. */
const askAgainMs = 60_000;
/** A page doesn't wait longer for what is only nice to know. */
const soonMs = 1000;

/** The address also goes to the browser. */
export function withoutLogin(address: string): string {
  if (!URL.canParse(address)) return address;
  const url = new URL(address);
  if (!url.username && !url.password) return address;
  url.username = "";
  url.password = "";
  return url.href.replace(/\/+$/, "");
}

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
  const shown = withoutLogin(address);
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
    const enough = known?.account.username ? rememberMs : askAgainMs;
    if (known && Date.now() - known.at < enough) return known.account;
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
    // What it said before is still right, also when the token has ended.
    if (!response.ok) throw words.refusal(response.status);
    const answer = (await response.json().catch(() => ({}))) as {
      username?: unknown;
      tokens?: { token?: unknown; expires?: unknown }[];
    };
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
    if (wanted.length === 0) {
      const { ok, status } = await ask("v1/account", token);
      if (!ok) throw refuse(status, isNew);
      return;
    }
    // One request for all of them, because ntfy allows only few.
    if (await mayRead(wanted, token, isNew)) return;
    for (const topic of wanted) {
      if (await mayRead([topic], token, isNew)) continue;
      throw new Problem(
        `${isNew ? "This token" : "NTFY_TOKEN"} can't read ${topic}. Let its user read the topic in ntfy.`,
        422,
      );
    }
  }

  async function mayRead(
    topics: string[],
    token: string,
    isNew: boolean,
  ): Promise<boolean> {
    const path = topics.map(encodeURIComponent).join(",");
    const response = await ask(`${path}/auth`, token);
    const answer = (await response.json().catch(() => undefined)) as unknown;
    if (response.status === 403) return false;
    if (!response.ok) throw refuse(response.status, isNew);
    if (Object(answer).success === true) return true;
    throw new Problem("Something else than ntfy answers at NTFY_URL.");
  }

  const refuse = (status: number, isNew: boolean) =>
    status === 401 && isNew
      ? new Problem(
          "ntfy doesn't accept this token. Copy it again, or create a new one.",
          422,
        )
      : words.refusal(status);

  return {
    without: "No messages from your apps. ntfy keeps them for some hours.",
    link: { label: "Open ntfy", url: shown },
    settings: topicSettings,

    async read() {
      const { username, endsAt } = await readAccount();
      const names = topics();
      const facts: ConnectionFact[] = [
        { name: "Address", value: shown.replace(/^https?:\/\//, "") },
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
            newAt: { label: "Create token", url: `${shown}/account` },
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
      return { toSave: tokens, installed() {} };
    },
  };
}
