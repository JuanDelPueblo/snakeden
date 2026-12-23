import {
  type CatalogEntry,
  type ChosenAccess,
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
  /** Empty until somebody chooses, when "Everyone" could be the whole internet. */
  access: ChosenAccess | "";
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
  const address = typed.address ?? proposed;
  // Whoever has set up a login wants it, unless something is known to stop working.
  const isBehindLogin =
    !template?.isLogin &&
    !template?.loginHint &&
    site?.login !== undefined &&
    address.trim().toLowerCase().endsWith(`.${site.login.domain}`);
  return {
    ...{ name, service, address },
    access:
      typed.access ??
      (isBehindLogin ? "login" : site?.reach === "tailscale" ? "everyone" : ""),
    port: typed.port ?? (port ? String(port) : ""),
    updatesItself: typed.updatesItself ?? false,
    answers: Object.assign(
      {},
      ...questionsOf(subject).map((question) =>
        answersTo(question, typed.answers, site?.lan),
      ),
    ) as Fields["answers"],
  };
}

function answersTo(
  { id, kind, default: usual, options, orFolder }: Question,
  typed: Fields["answers"],
  lan = "",
): Fields["answers"] {
  if (kind === "file") {
    const isWhat = typed[kindOf(id)] ?? usual ?? "file";
    return { [id]: typed[id] ?? "", ...(orFolder && { [kindOf(id)]: isWhat }) };
  }
  const first = kind === "choice" ? options?.[0]?.value : undefined;
  const proposed = usual === "{{lan}}" ? lan : usual;
  return { [id]: typed[id] ?? proposed ?? first ?? "" };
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
  const { name, address, service, port, updatesItself, answers, access } =
    fields;
  const isOpened = template !== undefined || service !== "";
  return {
    ...{ machine, name, updatesItself, answers },
    ...(template && { template: template.id }),
    ...(own && pasted),
    ...(isOpened && { address }),
    ...(isOpened && !template?.isLogin && access && { access }),
    // The den says what is wrong with a port that isn't one.
    ...(own && isOpened && { opens: { service, port: Number(port) || 0 } }),
  };
}
