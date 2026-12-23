import {
  type CatalogEntry,
  folderFor,
  type InstallRequest,
  type InstallSite,
  kindOf,
  type OwnApp,
  type Question,
} from "./shared.ts";

/** What the fields hold. */
export type Fields = {
  name: string;
  address: string;
  /** Only for a pasted file: the service behind the address, empty for none, and where it listens. */
  service: string;
  port: string;
  updatesItself: boolean;
  /** By the id of the question. */
  answers: Record<string, string>;
};

/** Only what somebody has typed or chosen. Everything else keeps following its default. */
export type Typed = Partial<Omit<Fields, "answers">> & Pick<Fields, "answers">;

/** What the form is about: an app of the catalog, or a pasted file that the den has read. */
export type Subject = {
  template?: CatalogEntry;
  own?: OwnApp;
};

export const questionsOf = ({ template, own }: Subject): Question[] =>
  template?.questions ?? own?.questions ?? [];

/** The den itself is often next to the apps, as in "den.example.com". */
export function domainOf(host: string): string | undefined {
  const parts = host.split(".");
  const isAddress = parts.every((part) => /^\d*$/.test(part));
  return parts.length < 3 || isAddress ? undefined : parts.slice(1).join(".");
}

export function fillIn(
  typed: Typed,
  subject: Subject,
  site: InstallSite | undefined,
  denHost: string,
): Fields {
  const { template, own } = subject;
  const services = own?.services ?? [];
  const service = typed.service ?? services[0]?.name ?? "";
  const port = services.find(({ name }) => name === service)?.port;
  const taken = site?.taken ?? [];
  const wanted = template?.name ?? own?.name ?? "";
  const name =
    typed.name ??
    freeName(wanted, " ", (one) => taken.includes(folderFor(one)));
  const domain = site?.domain ?? domainOf(denHost);
  const isFreeHost = !own?.address || !site?.hosts.includes(own.address);
  const proposed =
    own?.address && isFreeHost && typed.name === undefined
      ? own.address
      : domain && folderFor(name)
        ? `${freeName(folderFor(name), "-", (one) => site?.hosts.includes(`${one}.${domain}`) ?? false)}.${domain}`
        : "";
  return {
    ...{ name, service, address: typed.address ?? proposed },
    port: typed.port ?? (port ? String(port) : ""),
    updatesItself: typed.updatesItself ?? false,
    answers: Object.assign(
      {},
      ...questionsOf(subject).map((question) =>
        answersTo(question, typed.answers),
      ),
    ) as Fields["answers"],
  };
}

function answersTo(
  { id, kind, default: usual, options, orFolder }: Question,
  typed: Fields["answers"],
): Fields["answers"] {
  if (kind === "file") {
    const isWhat = typed[kindOf(id)] ?? usual ?? "file";
    return { [id]: typed[id] ?? "", ...(orFolder && { [kindOf(id)]: isWhat }) };
  }
  const first = kind === "choice" ? options?.[0]?.value : undefined;
  return { [id]: typed[id] ?? usual ?? first ?? "" };
}

/** The name itself, or the first free one with a number. */
function freeName(
  name: string,
  between: string,
  isTaken: (name: string) => boolean,
): string {
  if (name === "" || !isTaken(name)) return name;
  let count = 2;
  while (isTaken(`${name}${between}${count}`)) count += 1;
  return `${name}${between}${count}`;
}

export function requestOf(
  machine: string,
  { template, own }: Subject,
  fields: Fields,
  pasted: { compose: string; env: string },
): InstallRequest {
  const { name, address, service, port, updatesItself, answers } = fields;
  const isOpened = template !== undefined || service !== "";
  return {
    ...{ machine, name, updatesItself, answers },
    ...(template && { template: template.id }),
    ...(own && pasted),
    ...(isOpened && { address }),
    // The den says what is wrong with a port that isn't one.
    ...(own && isOpened && { opens: { service, port: Number(port) || 0 } }),
  };
}
