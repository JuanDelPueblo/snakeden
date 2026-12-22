import { parseDocument } from "yaml";
import { findMistakes } from "../compose-check.ts";
import type {
  AnswerMistake,
  CatalogEntry,
  InstallForm,
  InstallRequest,
  Question,
} from "./shared.ts";

/** What the fields hold, by the name that a mistake in them has too. The answers have their own names. */
export type Fields = {
  name: string;
  address: string;
  number: string;
  place: string;
  compose: string;
  /** The part of a Compose file that people open, and where it listens. */
  service: string;
  opens: string;
  answers: Record<string, string>;
};
/** Only what someone has typed or chosen. Everything else keeps following its default. */
export type Typed = Partial<Omit<Fields, "answers">> & Pick<Fields, "answers">;

export type Mistakes = Record<string, string>;

type Service = { name: string; port?: number };

/** What an app needs, whether it comes from the catalog or from a Compose file of one's own. */
export type Subject = {
  /** Undefined for a Compose file of one's own. */
  template?: CatalogEntry;
  /** The name that was given with the address of the page. */
  wantedName?: string;
  site: InstallForm;
  questions: Question[];
};

/** The parts of a Compose file, as far as it can be read. The first one with a number is the best guess. */
export function servicesOf(compose: string): Service[] {
  let file: unknown;
  try {
    file = parseDocument(compose, { merge: true }).toJS();
  } catch {
    return [];
  }
  const { services } = asData(file);
  return Object.entries(asData(services)).map(([name, service]) => {
    const { ports, expose } = asData(service);
    const [port] = [ports, expose].flatMap((list) =>
      Array.isArray(list) ? list.flatMap(insideNumber) : [],
    );
    return { name, port };
  });
}

/** Reads "8080:80", "127.0.0.1:8080:80/tcp", 80 and { target: 80 }. */
function insideNumber(entry: unknown): number[] {
  const text = String(asData(entry).target ?? entry);
  const number = Number(/(\d+)(?:-\d+)?(?:\/tcp)?$/.exec(text)?.[1]);
  return number > 0 ? [number] : [];
}

const asData = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The questions for the values that a Compose file leaves open and the den has asked for. */
export const questionsFor = (missing: string[], compose: string): Question[] =>
  missing
    .filter((id) => compose.includes(id))
    .map((id) => ({
      id,
      label: id,
      kind: /pass|secret|token|key/i.test(id) ? "password" : "text",
    }));

export function fillIn(
  typed: Typed,
  { template, wantedName, site, questions }: Subject,
): Fields {
  const compose = typed.compose ?? "";
  const services = template ? [] : servicesOf(compose);
  const main = services.find(({ port }) => port) ?? services[0];
  // An empty one means that nobody opens the app.
  const service =
    typed.service === "" || services.some(({ name }) => name === typed.service)
      ? typed.service!
      : (main?.name ?? "");
  const listens = services.find(({ name }) => name === service)?.port;
  const name =
    typed.name ??
    wantedName ??
    freeName(template?.id ?? toName(main?.name ?? ""), site.takenNames);
  return {
    name,
    address:
      typed.address ??
      (site.address === "number"
        ? (site.machineAddress ?? "")
        : name && site.domain
          ? freeName(name, site.takenAddresses, `.${site.domain}`)
          : ""),
    number: typed.number ?? "",
    place: typed.place ?? site.places[0]?.id ?? "",
    compose,
    service,
    opens: typed.opens ?? String(listens ?? ""),
    answers: Object.fromEntries(
      questions.map((question) => [
        question.id,
        typed.answers[question.id] ?? defaultOf(question),
      ]),
    ),
  };
}

const toName = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** The name itself if it's free, or the first free one with a number. `end` comes after that. */
function freeName(name: string, taken: string[], end = ""): string {
  if (name === "" || !taken.includes(name + end)) return name + end;
  let count = 2;
  while (taken.includes(`${name}-${count}${end}`)) count += 1;
  return `${name}-${count}${end}`;
}

export const browserTimeZone = () =>
  Intl.DateTimeFormat().resolvedOptions().timeZone;

function defaultOf({ kind, default: proposed, options, optional }: Question) {
  if (proposed !== undefined) return proposed;
  if (kind === "time-zone") return browserTimeZone();
  if (kind === "choice" && !optional) return options?.[0]?.value ?? "";
  return "";
}

const wrongName = "Use only lower-case letters, numbers and single dashes.";
/** The den says the same. */
const needsSlash = "Start with a slash, as in /mnt/media.";

/** What is wrong with a name while it's typed. A dash at its end can still get something behind it. */
export function nameMistake(
  name: string,
  { takenNames }: InstallForm,
): string | undefined {
  if (takenNames.includes(name)) return "This name is taken.";
  return /[^a-z0-9-]/.test(name) ? wrongName : undefined;
}

/** Everything that is wrong without asking the den, in the order of the fields. */
export function checkFields(
  fields: Fields,
  { template, wantedName, site, questions }: Subject,
): Mistakes {
  const isOpened = template !== undefined || fields.service !== "";
  const mistakes: Mistakes = {};
  const check = (field: string, isRight: boolean, text: string) => {
    if (!isRight) mistakes[field] ??= text;
  };
  if (!template) {
    check("compose", fields.compose.trim() !== "", "Paste a Compose file.");
    const [first] = composeMistakes(fields.compose);
    if (first) check("compose", false, inLine(first));
  }
  check("name", fields.name !== "", "Enter a name.");
  const taken = nameMistake(fields.name, site);
  if (taken) check("name", false, taken);
  check("name", /^[a-z0-9]+(-[a-z0-9]+)*$/.test(fields.name), wrongName);
  const address = fields.address.trim();
  if (!isOpened) {
    // Nobody needs its address.
  } else if (site.address === "name") {
    check(
      "address",
      /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(address),
      `Enter an address such as films.${site.domain ?? "example.com"}.`,
    );
  } else {
    check(
      "address",
      /^[^\s/]+$/.test(address),
      "Enter the machine's address, without http.",
    );
    check("number", isNumber(fields.number), "Enter a number up to 65535.");
  }
  if (!template && isOpened) {
    check("opens", isNumber(fields.opens), "Enter a number up to 65535.");
  }
  for (const { id, kind, optional } of questions) {
    const answer = fields.answers[id]!.trim();
    if (answer === "") {
      // The den may still have the password of an app whose data was kept, and asks if it doesn't.
      const isKept = kind === "password" && fields.name === wantedName;
      check(id, optional === true || isKept, "This can't be empty.");
    } else if (kind === "folder") {
      check(id, answer.startsWith("/"), needsSlash);
    }
  }
  if (site.places.length === 0) {
    check("place", fields.place.trim().startsWith("/"), needsSlash);
  }
  return mistakes;
}

const isNumber = (text: string) =>
  /^\d{1,5}$/.test(text.trim()) && Number(text) > 0 && Number(text) < 65536;

export const composeMistakes = (text: string): AnswerMistake[] =>
  text.trim() === ""
    ? []
    : findMistakes([{ file: "compose.yaml", text }], [])
        .map(({ line, text: what }) => ({ field: "compose", line, text: what }))
        .sort((a, b) => (a.line ?? 0) - (b.line ?? 0));

const inLine = ({ line, text }: AnswerMistake) =>
  line ? `Line ${line}: ${text}` : text;

/** The mistakes that the den found, by field. `unknown` has those that no field on the page is for. */
export function sortMistakes(
  found: AnswerMistake[],
  { template, site, questions }: Subject,
): { mistakes: Mistakes; unknown: AnswerMistake[] } {
  const shown = new Set([
    ...["name", "address"],
    ...(site.address === "number" ? ["number"] : []),
    ...(site.places.length === 1 ? [] : ["place"]),
    ...(template ? [] : ["compose", "opens"]),
    ...questions.map(({ id }) => id),
  ]);
  const mistakes: Mistakes = {};
  const unknown: AnswerMistake[] = [];
  for (const mistake of found) {
    if (!shown.has(mistake.field)) unknown.push(mistake);
    else mistakes[mistake.field] ??= inLine(mistake);
  }
  return { mistakes, unknown };
}

export function requestOf(
  machine: string,
  fields: Fields,
  { template, site }: Subject,
): InstallRequest {
  const isOpened = template !== undefined || fields.service !== "";
  return {
    machine,
    name: fields.name,
    ...(template ? { template: template.id } : { compose: fields.compose }),
    ...(!template &&
      isOpened && {
        opens: { service: fields.service, port: Number(fields.opens) },
      }),
    answers: fields.answers,
    address: isOpened ? fields.address.trim() : "",
    ...(isOpened &&
      site.address === "number" && { number: Number(fields.number) }),
    place: fields.place.trim(),
    timeZone: browserTimeZone(),
  };
}
