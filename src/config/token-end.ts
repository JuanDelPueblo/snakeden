/** A token that something here uses, and when it ends. */
export type TokenEnd = {
  /** The name of the variable that has it, such as "GITHUB_TOKEN". */
  name: string;
  /** ISO date */
  endsAt: string;
};

const day = 24 * 60 * 60_000;
/** Long enough for somebody who is on holiday. */
const warningMs = 14 * day;

/** GitHub says it with every answer. Undefined for a token without an end, and for an answer of others. */
export function readTokenEnd(headers: Headers): string | undefined {
  const text = headers.get("github-authentication-token-expiration") ?? "";
  const [, date, time, zone = ""] =
    /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (UTC|[+-]\d{4})$/.exec(text.trim()) ??
    [];
  if (!date) return undefined;
  const offset = zone === "UTC" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const at = new Date(`${date}T${time}${offset}`);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

/** What to say about a token that ends within two weeks. `todo` says where the new one goes. */
export function aboutTokenEnd(
  { name, endsAt }: TokenEnd,
  todo: string,
  now: Date,
  {
    machine,
    service = "GitHub",
  }: {
    /** The machine that uses it. Leave it out for the den itself. */
    machine?: string;
    /** Where it's from. */
    service?: string;
  } = {},
):
  | {
      level: "warning" | "critical";
      title: string;
      text: string;
      since: string;
    }
  | undefined {
  const end = Date.parse(endsAt);
  if (end - now.getTime() > warningMs) return undefined;
  const isOver = end <= now.getTime();
  const date = new Intl.DateTimeFormat("en-GB", {
    ...{ day: "numeric", month: "long", year: "numeric", timeZone: "UTC" },
  }).format(end);
  return {
    level: isOver ? "critical" : "warning",
    title: `${name}${machine ? ` of ${machine}` : ""} ${isOver ? "ended" : "ends"} on ${date}`,
    text: `Create a new token ${service === "GitHub" ? "on" : "in"} ${service}. ${todo}`,
    since: new Date(end - warningMs).toISOString(),
  };
}
