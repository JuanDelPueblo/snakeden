import type { Den } from "../../../core/den.ts";
import {
  type AppInstalls,
  type FileInGit,
  type GitChange,
  type InstallSite,
  type NewApp,
  Problem,
  type ReadGit,
  type UpdatesDriver,
} from "../../../core/drivers.ts";
import { unifiedDiff } from "../../../core/unified-diff.ts";
import { findExposed, findMistakes } from "../compose-check.ts";
import { catalog } from "./catalog.ts";
import { cleanPath, findAppIn, findRecordedIn, isBelow } from "./folders.ts";
import { keepImages, versionWords } from "./images.ts";
import {
  asData,
  servicesIn,
  takeOwnCompose,
  warningsFor,
} from "./own-compose.ts";
import { type Made, pathOf, type Records } from "./records.ts";
import {
  type AnswerMistake,
  type CatalogEntry,
  type InstallForm,
  type InstallPlan,
  type InstallRequest,
  whyNotReady,
} from "./shared.ts";
import {
  checkAnswers,
  type Exposure,
  expose,
  passwordName,
  renderCompose,
  secretsIn,
  type Template,
} from "./template.ts";

export class WrongAnswers extends Error {
  constructor(readonly mistakes: AnswerMistake[]) {
    super("Some answers are wrong.");
  }
}

/** Everything that an install needs to know. It holds no password. */
export type Planned = {
  plan: InstallPlan;
  title: string;
  icon?: string;
  made: Made;
  /** The typed passwords, by the names that the Compose file uses. Only for the request itself. */
  passwords: Record<string, string>;
};

const iconFolder =
  "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons" as const;
/** Templates name the file, and its ending is also the name of the folder. */
const iconUrl = (file: string) =>
  `${iconFolder}/${file.split(".").at(-1)}/${file}`;

export const catalogEntries = (): CatalogEntry[] =>
  catalog.map(({ id, name, description, group, icon, website, questions }) => ({
    id,
    name,
    description,
    group,
    icon: iconUrl(icon),
    website,
    questions,
  }));

export function needInstaller({ state }: Den, machineId: string) {
  const machine = state.read().machines.find(({ id }) => id === machineId);
  if (!machine) throw new Problem("This machine doesn't exist anymore.", 404);
  const found = state.findInstaller(machineId);
  if (!found) {
    throw new Problem(
      whyNotReady(machine) ??
        `Apps can't be installed on ${machine.name}, because its apps don't come from files in Git.`,
      409,
    );
  }
  return { machine, ...found };
}

/** An address of the machine itself, where another app is open with a number behind it. */
function machineAddress({ state }: Den, machineId: string): string | undefined {
  const counts = new Map<string, number>();
  for (const { machineId: own, links } of state.read().apps) {
    if (own !== machineId) continue;
    for (const { url } of links) {
      if (!URL.canParse(url)) continue;
      const { hostname, port } = new URL(url);
      if (port) counts.set(hostname, (counts.get(hostname) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

type Place = InstallForm["places"][number] & {
  isApart: boolean;
  isTyped?: true;
};

async function placesOn(
  { state }: Den,
  machineId: string,
  { dataFolder }: InstallSite,
): Promise<Place[]> {
  const storage = state.findStorage(machineId);
  if (storage) {
    const places = await storage.dataPlaces();
    return places.map((place) => ({ ...place, isApart: true }));
  }
  return dataFolder
    ? [{ id: dataFolder, path: dataFolder, isApart: false }]
    : [];
}

/** Also those of installs that aren't finished, because these apps aren't there yet. */
function takenAddresses({ state }: Den, records: Records): string[] {
  const urls = [
    ...state.read().apps.flatMap(({ links }) => links.map(({ url }) => url)),
    ...records
      .all()
      .flatMap((one) =>
        one.made?.url && !records.isLeft(one) ? [one.made.url] : [],
      ),
  ];
  const hosts = urls.flatMap((url) =>
    URL.canParse(url) ? [new URL(url).hostname] : [],
  );
  return [...new Set(hosts)].sort();
}

function takenNames({ state }: Den, records: Records, machineId: string) {
  const ofApps = state
    .read()
    .apps.filter((app) => app.machineId === machineId)
    .map(({ id }) => id.slice(id.indexOf("/") + 1));
  // Data that was kept is there for the same app. The plan refuses its name for any other one.
  const ofRecords = records
    .all()
    .filter((one) => one.machineId === machineId && !records.isLeft(one))
    .map(({ name }) => name);
  return [...ofApps, ...ofRecords];
}

export async function installForm(
  den: Den,
  records: Records,
  machineId: string,
): Promise<InstallForm> {
  const { installs } = needInstaller(den, machineId);
  const site = await installs.site(machineId);
  const places = site.problem ? [] : await placesOn(den, machineId, site);
  return {
    problem: site.problem,
    takenNames: [
      ...new Set([...site.takenNames, ...takenNames(den, records, machineId)]),
    ].sort(),
    takenAddresses: takenAddresses(den, records),
    address: site.address ? "name" : "number",
    domain: site.address?.domain,
    machineAddress: machineAddress(den, machineId),
    places: places.map(({ isApart: _, ...place }) => place),
  };
}

const hostName =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const isPort = (value: number) =>
  Number.isInteger(value) && value >= 1 && value <= 65535;

/** "paper-less" and "DB_PASSWORD" become PAPER_LESS_DB_PASSWORD. */
export function storedName(app: string, name: string): string {
  const start = app.toUpperCase().replaceAll("-", "_");
  return `${/^\d/.test(start) ? "APP_" : ""}${start}_${name.toUpperCase()}`;
}

function readable(name: string): string {
  const words = name.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Works out what an install would write and make, and changes nothing. Its id stands for all of that, so
 * that nobody confirms something else. Throws `WrongAnswers`.
 */
export async function makePlan(
  den: Den,
  records: Records,
  request: InstallRequest,
): Promise<Planned> {
  const { machine, installs, git } = needInstaller(den, request.machine);
  const site = await installs.site(machine.id);
  if (site.problem) throw new Problem(site.problem, 409);

  const mistakes: AnswerMistake[] = [];
  const wrong = (field: string, text: string) => mistakes.push({ field, text });
  const { name } = request;
  const id = `${machine.id}/${name}`;
  const template = catalog.find((one) => one.id === request.template);
  if (request.template !== undefined && !template) {
    throw new Problem("This app isn't in the catalog anymore.", 404);
  }
  const record = records.get(id);
  const isLeft = record !== undefined && records.isLeft(record);
  const kept =
    isLeft && template && record.made?.template === template.id
      ? record.made
      : undefined;
  const isKnown =
    site.takenNames.includes(name) ||
    takenNames(den, records, machine.id).includes(name);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 40) {
    wrong(
      "name",
      "Use up to 40 lower-case letters, numbers and single dashes.",
    );
  } else if (record && !isLeft && record.stage !== "installed") {
    wrong(
      "name",
      "Something with this name isn't finished. Finish or remove that first.",
    );
  } else if (isLeft && !kept) {
    wrong(
      "name",
      "Data of another app was kept under this name. Choose another one.",
    );
  } else if (isKnown) {
    wrong("name", "This name is taken.");
  }

  const place = await findPlace(den, machine.id, site, request.place, kept);
  if ("text" in place) wrong("place", place.text);
  const dataPath =
    "text" in place
      ? "/data"
      : (kept?.data?.path ?? cleanPath(`${place.path}/${name}`));
  if (!("text" in place) && !kept?.data) {
    const other =
      findRecordedIn(records, machine.id, dataPath, id) ??
      // Someone who types a folder can hit that of an app that the den didn't install.
      (place.isTyped &&
        (await findAppIn(den.state, installs, machine.id, dataPath, id)));
    if (other) {
      wrong("place", `${other} has its files there. Choose another folder.`);
    }
  }

  const address = checkAddress(den, records, machine, site, request, wrong);
  const source = template
    ? takeTemplate(
        template,
        request,
        { dataPath, ...address },
        kept ? await findKept(installs, template, name, kept) : [],
      )
    : takeOwnCompose(request.compose ?? "", dataPath);
  if ("mistakes" in source) {
    throw new WrongAnswers([...mistakes, ...source.mistakes]);
  }

  const chosen = template
    ? template.questions
        .filter(({ kind }) => kind === "password")
        .map((one) => ({
          id: one.id,
          label: one.label,
          name: passwordName(one.id),
        }))
    : secretsIn(source.compose).map((one) => ({
        id: one,
        label: one,
        name: one,
      }));
  const random = template?.secrets ?? [];
  const names = [...random, ...chosen].map((one) => one.name);
  const secrets = Object.fromEntries(
    names.map((one) => [one, storedName(name, one)]),
  );
  if (new Set(Object.values(secrets)).size < names.length) {
    wrong("compose", "Two missing values differ only in capitals. Rename one.");
  }
  if (!template) checkOwnAnswers(chosen, request.answers, wrong);

  // Without a mark of its own yet, everything that is there already belongs to something else.
  const stored = await installs.findSecrets(
    Object.values(secrets),
    kept?.mark ?? "",
  );
  if ([...stored.values()].includes(false)) {
    wrong(
      "name",
      "Passwords with this name are stored already. Choose another one.",
    );
  }
  for (const one of chosen) {
    const value = request.answers[one.id];
    // One that is stored already counts, and what was typed doesn't.
    if (!value || stored.has(secrets[one.name]!)) continue;
    const problem = installs.secretProblem?.(value);
    if (problem && !mistakes.some(({ field }) => field === one.id)) {
      wrong(one.id, problem);
    }
  }
  if (mistakes.length > 0) throw new WrongAnswers(mistakes);

  const title =
    template && template.id === name ? template.name : readable(name);
  const older = kept && keepImages(source.compose, record?.images ?? {});
  const compose = open(older?.compose ?? source.compose, {
    template,
    title,
    request,
    site,
    url: address.url,
  });
  const late = findMistakes([{ file: "", text: compose }], []);
  if (late.length > 0) {
    throw new WrongAnswers(
      late.map(({ text }) => ({ field: "compose", text })),
    );
  }

  const composeFile = site.composeFile(name);
  const app: NewApp = {
    machineId: machine.id,
    name,
    compose,
    composeFile,
    secrets,
  };
  const seen = readOnce(git);
  const files = await filesFor(installs, seen, app);

  const hasData = source.folders.length > 0 || kept?.data !== undefined;
  const isElsewhere =
    kept?.data && !("text" in place) && !isBelow(kept.data.path, place.path);
  const isApart = !("text" in place) && place.isApart;
  const notes = [
    ...(site.notes ?? []),
    ...source.notes,
    ...warningsFor(compose, hasData ? dataPath : undefined),
    ...(template
      ? []
      : findExposed([{ file: "", text: compose }], []).map(
          (one) => `Anyone with access to Git can read the value of ${one}.`,
        )),
    ...address.notes,
    ...(hasData && !kept && !isApart && den.state.findStorage(machine.id)
      ? ["If you go back after an update, data in this folder stays as it is."]
      : []),
    ...(kept && chosen.some((one) => stored.has(secrets[one.name]!))
      ? ["The passwords from before still count, not the ones you typed now."]
      : []),
    ...(isElsewhere ? [`The kept data stays in ${kept.data!.path}.`] : []),
    ...(older
      ? [
          `The kept data belongs to version ${versionWords(older.images, "from")}, so that one is installed and not ${versionWords(older.images, "to")} from the catalog.`,
        ]
      : []),
  ];
  const plan: Omit<InstallPlan, "id"> = {
    files: files.map(({ file, text, seen: version, before }) => ({
      path: pathOf(file),
      text,
      isNew: version === undefined,
      ...(before !== undefined && { diff: unifiedDiff(before, text) }),
    })),
    ...(hasData && { dataPath }),
    usesKept: kept !== undefined,
    secrets: Object.values(secrets),
    url: address.url,
    notes,
  };
  const data = hasData
    ? {
        ...(kept?.data ??
          (!("text" in place) && place.isApart ? { place: place.id } : {})),
        path: dataPath,
        folders: source.folders,
        owner: source.owner,
      }
    : undefined;
  const newOnes = chosen.filter((one) => !stored.has(secrets[one.name]!));
  // A typed password isn't part of the id, because the id could then be used to guess it.
  const content = JSON.stringify([
    id,
    plan,
    files.map(({ file, seen: version }) => [file, version]),
    data,
    secrets,
    random,
    newOnes,
  ]);
  return {
    plan: {
      id: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
      ...plan,
    },
    title,
    icon: template && iconUrl(template.icon),
    passwords: Object.fromEntries(
      newOnes.map((one) => [one.name, request.answers[one.id] ?? ""]),
    ),
    made: {
      mark: kept?.mark ?? crypto.randomUUID(),
      template: template?.id,
      compose,
      composeFile,
      // Names from before stay in the list, so that a removal finds them.
      secrets: { ...kept?.secrets, ...secrets },
      random,
      chosen: newOnes,
      ...(data && { data: { ...data, job: crypto.randomUUID() } }),
      url: address.url,
    },
  };
}

/** The questions for passwords that are still there from before, so nobody has to type them again. */
async function findKept(
  installs: AppInstalls,
  { questions }: Template,
  app: string,
  { mark }: Made,
): Promise<string[]> {
  const nameOf = (id: string) => storedName(app, passwordName(id));
  const ids = questions
    .filter(({ kind }) => kind === "password")
    .map(({ id }) => id);
  const stored = await installs.findSecrets(ids.map(nameOf), mark);
  return ids.filter((id) => stored.get(nameOf(id)));
}

/** Reads each file once, so that a plan fits together. */
export function readOnce(git: UpdatesDriver): ReadGit {
  const known = new Map<string, Promise<FileInGit | undefined>>();
  return (file) => {
    const found = known.get(file) ?? git.readFile(file);
    known.set(file, found);
    return found;
  };
}

type PlannedFile = GitChange & { text: string; before?: string };

/** What has to be in Git for a new app. */
export async function filesFor(
  installs: AppInstalls,
  read: ReadGit,
  app: NewApp,
): Promise<PlannedFile[]> {
  const { composeFile } = app;
  if (await read(composeFile)) {
    throw new WrongAnswers([
      {
        field: "name",
        text: `Git has a file ${pathOf(composeFile)} already. Choose another name.`,
      },
    ]);
  }
  const others = await installs.plan(app, read);
  const all = [{ file: composeFile, text: app.compose }, ...others];
  return Promise.all(
    all.map(async ({ file, text }) => {
      const now = await read(file);
      return {
        file,
        text,
        ...(now && { seen: now.version, before: now.text }),
      };
    }),
  );
}

async function findPlace(
  den: Den,
  machineId: string,
  site: InstallSite,
  wanted: string,
  kept?: Made,
): Promise<Place | { text: string }> {
  const places = await placesOn(den, machineId, site);
  const folder = wanted.startsWith("/") ? cleanPath(wanted) : wanted;
  const known = places.find(
    ({ id, path }) => id === wanted || cleanPath(path) === folder,
  );
  if (known) return known;
  // The data has its place already.
  if (kept?.data && places[0]) return places[0];
  if (!wanted.startsWith("/")) {
    return { text: "Choose where its data goes." };
  }
  const [problem] = checkAnswers(
    { questions: [{ id: "place", kind: "folder", label: "" }] },
    { place: wanted },
  );
  return problem ?? { id: folder, path: folder, isApart: false, isTyped: true };
}

function checkAddress(
  { state }: Den,
  records: Records,
  machine: { id: string; name: string },
  site: InstallSite,
  { address, number, compose, opens }: InstallRequest,
  wrong: (field: string, text: string) => void,
): { url?: string; host: string; notes: string[] } {
  const host = address.toLowerCase();
  // An app that only works in the background has no address.
  if (compose !== undefined && !opens) return { host, notes: [] };
  const addresses = [
    ...state
      .read()
      .apps.flatMap(({ name, machineId, links }) =>
        links.map(({ url }) => ({ app: { name, machineId }, url })),
      ),
    // An install that isn't finished has no app yet, and still wants its address.
    ...records.all().flatMap((one) => {
      const { title: name, machineId, made } = one;
      return made?.url && !records.isLeft(one)
        ? [{ app: { name, machineId }, url: made.url }]
        : [];
    }),
  ].flatMap(({ app, url }) =>
    URL.canParse(url) ? [{ app, url: new URL(url) }] : [],
  );
  // Something like 10.0.0.256 looks like a name, and 10.1 would become another address.
  const isHost =
    hostName.test(host) &&
    URL.canParse(`http://${host}`) &&
    new URL(`http://${host}`).hostname === host;
  if (number === undefined && site.address) {
    if (!isHost || !host.includes(".")) {
      wrong(
        "address",
        `Enter an address such as films.${site.address.domain ?? "example.com"}.`,
      );
    }
    const other = addresses.find(({ url }) => url.hostname === host);
    if (other) wrong("address", `${other.app.name} has this address already.`);
    const { domain } = site.address;
    const isOther = domain && !host.endsWith(`.${domain}`);
    return {
      host,
      url: `https://${host}`,
      notes: isOther
        ? [
            `The other apps on ${machine.name} have addresses that end with ${domain}. Make sure that ${host} leads there too.`,
          ]
        : [],
    };
  }
  if (!isHost) {
    wrong("address", "Enter the machine's address, without http.");
  }
  if (number === undefined || !isPort(number)) {
    wrong("number", "Enter a number up to 65535.");
    return { host, notes: [] };
  }
  const other = addresses.find(
    ({ app, url }) =>
      app.machineId === machine.id &&
      url.hostname === host &&
      url.port === String(number),
  );
  if (other) wrong("number", `${other.app.name} uses this number already.`);
  return { host, url: `http://${host}:${number}`, notes: [] };
}

function takeTemplate(
  template: Template,
  { answers, timeZone }: InstallRequest,
  { dataPath, url, host }: { dataPath: string; url?: string; host: string },
  known: string[],
) {
  const mistakes = checkAnswers(
    { questions: template.questions.filter(({ id }) => !known.includes(id)) },
    Object.fromEntries(
      Object.entries(answers).filter(([id]) => !known.includes(id)),
    ),
  ).map(({ id, text }) => ({ field: id, text }));
  if (mistakes.length > 0) return { mistakes };
  const plain = template.questions.filter(({ kind }) => kind !== "password");
  const compose = renderCompose(template.compose, {
    ...Object.fromEntries(plain.map(({ id }) => [id, answers[id] ?? ""])),
    data: dataPath,
    url: url ?? "",
    host,
    time_zone: validZone(timeZone),
  });
  return {
    compose,
    folders: template.data.folders,
    owner: template.data.owner,
    notes: [] as string[],
  };
}

function validZone(zone: string | undefined): string {
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone === undefined) return own;
  const questions = [{ id: "zone", kind: "time-zone" as const, label: "" }];
  return checkAnswers({ questions }, { zone }).length === 0 ? zone : own;
}

function checkOwnAnswers(
  chosen: Made["chosen"],
  answers: InstallRequest["answers"],
  wrong: (field: string, text: string) => void,
) {
  for (const { id } of chosen) {
    const problem = problemWithValue(answers[id]);
    if (problem) wrong(id, problem);
  }
  for (const id of Object.keys(answers)) {
    if (!chosen.some((one) => one.id === id)) {
      wrong(id, "The file doesn't ask for this.");
    }
  }
}

/** What is wrong with the value of a name that a Compose file of one's own leaves open. */
export function problemWithValue(value: string | undefined) {
  if (!value?.trim()) return "This can't be empty.";
  return /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
    ? "Leave out line breaks and tabs."
    : undefined;
}

/** Adds what makes an app show up with its name, and what lets people open it. */
function open(
  compose: string,
  options: {
    template?: Template;
    title: string;
    request: InstallRequest;
    site: InstallSite;
    url?: string;
  },
): string {
  const { template, title, request, site, url } = options;
  const services = servicesIn(compose);
  const opens = template ?? request.opens;
  const service = opens?.service ?? services[0]![0];
  const own = services.find(([name]) => name === service)?.[1];
  if (!own) {
    throw new WrongAnswers([
      { field: "opens", text: `The file has no service "${service}".` },
    ]);
  }
  if (opens && !isPort(opens.port)) {
    throw new WrongAnswers([
      { field: "opens", text: "Enter a number up to 65535." },
    ]);
  }
  const hasName = services.some(([, one]) =>
    labelsOf(one).has("homepage.name"),
  );
  const exposure: Exposure = {
    labels: template
      ? {
          "homepage.name": title,
          "homepage.description": template.description,
          "homepage.group": template.group,
          "homepage.icon": template.icon,
        }
      : hasName
        ? {}
        : { "homepage.name": title },
  };
  if (opens && url) {
    if (own.network_mode !== undefined) {
      throw new WrongAnswers([
        {
          field: "opens",
          text: `${service} doesn't have a network of its own, so it can't get an address here.`,
        },
      ]);
    }
    if (request.number === undefined && site.address) {
      Object.assign(
        exposure.labels,
        site.address.labels(request.name, new URL(url).hostname, opens.port),
      );
      exposure.networks = site.address.networks;
    } else {
      exposure.labels["homepage.href"] = url;
      exposure.port = { host: request.number!, container: opens.port };
    }
  }
  return expose(compose, service, exposure);
}

function labelsOf({ labels }: Record<string, unknown>): Set<string> {
  return new Set(
    Array.isArray(labels)
      ? labels.map((label) => String(label).split("=", 1)[0]!)
      : Object.keys(asData(labels)),
  );
}
